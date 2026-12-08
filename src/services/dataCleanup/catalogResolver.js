import mongoose from "mongoose";
import { testSchema } from "../../models/newTest.model.js";
import { addPannel } from "../../models/AddPannel.model.js";
import { Package } from "../../models/addPackage.model.js";
import { isTruthyFlag } from "./policy.js";

/*
 * Resolves what a booking actually contains (tests, panels -> tests,
 * packages -> tests/panels -> tests) so the policy can tell whether the booking
 * has documented tests and whether those are exception (WIDAL) tests.
 *
 * Mirrors the lab-report page: a booked id may point to a base (Super Admin)
 * catalogue item or to the tenant's own copy (originalTestId / originalPanelId /
 * originalPackageId). Anything that cannot be resolved is reported as
 * "unresolved" and the policy then keeps the booking like a documented one.
 */

const HEX24 = /^[a-f0-9]{24}$/i;
const FETCH_CHUNK = 500;

const KIND_CONFIG = {
    test: {
        model: testSchema,
        fields: "_id Name Short_name isDocumentedTest tenantId originalTestId",
        originalKey: "originalTestId",
        nameKeys: ["Name", "Short_name"],
    },
    panel: {
        model: addPannel,
        fields: "_id name Short_name tests testsId tenantId originalPanelId",
        originalKey: "originalPanelId",
        nameKeys: ["name", "Short_name"],
    },
    package: {
        model: Package,
        fields: "_id packageName testIds pannelIds testname pannelname tenantId originalPackageId",
        originalKey: "originalPackageId",
        nameKeys: ["packageName"],
    },
};

const COLLECTION_TO_KIND = {
    testschema: "test",
    test: "test",
    addpannel: "panel",
    pannel: "panel",
    panel: "panel",
    package: "package",
};

export const idString = (value) => {
    if (value === null || value === undefined) return "";
    if (typeof value === "object" && value._id && !(value instanceof mongoose.Types.ObjectId)) {
        return idString(value._id);
    }
    return String(value).trim();
};

const normName = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const uniq = (values) => [...new Set(values)];

export const splitNames = (value) => {
    if (Array.isArray(value)) return value.map((item) => String(item ?? "").trim()).filter(Boolean);
    return String(value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
};

export const kindForCollection = (collectionName) => COLLECTION_TO_KIND[normName(collectionName)] || null;

export class CatalogResolver {
    constructor({ isExceptionName }) {
        this.isExceptionName = typeof isExceptionName === "function" ? isExceptionName : () => false;
        this.kinds = {};
        for (const [kind, config] of Object.entries(KIND_CONFIG)) {
            this.kinds[kind] = {
                ...config,
                byId: new Map(),
                missing: new Set(),
                copies: new Map(), // tenantKey -> Map(originalId -> [docs])
                names: new Map(), // tenantKey ("" = base) -> Map(lowerName -> [docs])
            };
        }
        this.loadedScopes = new Set();
    }

    register(kindName, docs) {
        const kind = this.kinds[kindName];
        for (const doc of docs) {
            const id = idString(doc._id);
            if (!id) continue;
            if (kind.byId.has(id)) continue;
            kind.byId.set(id, doc);
            kind.missing.delete(id);

            const tenantKey = doc.tenantId ? idString(doc.tenantId) : "";
            const originalId = idString(doc[kind.originalKey]);
            if (tenantKey && originalId) {
                if (!kind.copies.has(tenantKey)) kind.copies.set(tenantKey, new Map());
                const byOriginal = kind.copies.get(tenantKey);
                if (!byOriginal.has(originalId)) byOriginal.set(originalId, []);
                byOriginal.get(originalId).push(doc);
            }

            if (!kind.names.has(tenantKey)) kind.names.set(tenantKey, new Map());
            const nameMap = kind.names.get(tenantKey);
            for (const key of kind.nameKeys) {
                const name = normName(doc[key]);
                if (!name) continue;
                if (!nameMap.has(name)) nameMap.set(name, []);
                const list = nameMap.get(name);
                if (!list.includes(doc)) list.push(doc);
            }
        }
    }

    async loadScope(scopeKey, filter) {
        if (this.loadedScopes.has(scopeKey)) return;
        for (const kindName of Object.keys(this.kinds)) {
            const kind = this.kinds[kindName];
            const docs = await kind.model.find(filter).select(kind.fields).lean();
            this.register(kindName, docs);
        }
        this.loadedScopes.add(scopeKey);
    }

    /** Loads the Super Admin base catalogue (once) and the tenant's own catalogue. */
    async prepareTenant(tenantId) {
        await this.loadScope("base", { tenantId: null });
        const tenantKey = idString(tenantId);
        if (tenantKey && HEX24.test(tenantKey)) {
            await this.loadScope(tenantKey, { tenantId: new mongoose.Types.ObjectId(tenantKey) });
        }
    }

    async ensureIds(kindName, ids) {
        const kind = this.kinds[kindName];
        const unknown = uniq(ids.map(idString))
            .filter((id) => HEX24.test(id) && !kind.byId.has(id) && !kind.missing.has(id));
        for (let index = 0; index < unknown.length; index += FETCH_CHUNK) {
            const chunk = unknown.slice(index, index + FETCH_CHUNK);
            const docs = await kind.model
                .find({ _id: { $in: chunk.map((id) => new mongoose.Types.ObjectId(id)) } })
                .select(kind.fields)
                .lean();
            this.register(kindName, docs);
            chunk.forEach((id) => {
                if (!kind.byId.has(id)) kind.missing.add(id);
            });
        }
    }

    candidates(kindName, id, tenantId) {
        const kind = this.kinds[kindName];
        const key = idString(id);
        if (!key) return [];
        const result = [];
        const direct = kind.byId.get(key);
        if (direct) result.push(direct);
        const copies = kind.copies.get(idString(tenantId))?.get(key) || [];
        for (const copy of copies) {
            if (!result.includes(copy)) result.push(copy);
        }
        return result;
    }

    byName(kindName, name, tenantId) {
        const kind = this.kinds[kindName];
        const key = normName(name);
        if (!key) return [];
        const tenantDocs = kind.names.get(idString(tenantId))?.get(key) || [];
        const baseDocs = kind.names.get("")?.get(key) || [];
        return uniq([...tenantDocs, ...baseDocs]);
    }

    /** The app prefers the tenant's own copy of a catalogue item over the base item. */
    preferred(docs, tenantId) {
        const tenantKey = idString(tenantId);
        return docs.find((doc) => idString(doc.tenantId) === tenantKey) || docs[0] || null;
    }

    namesOf(kindName, docs) {
        const keys = this.kinds[kindName].nameKeys;
        return docs.flatMap((doc) => keys.map((key) => normName(doc[key]))).filter(Boolean);
    }

    /**
     * Test entry built from ALL candidate documents (base + tenant copy):
     * documented if any candidate is documented (conservative), and an exception
     * only when every documented candidate carries an exception name.
     */
    testEntry(docs, tenantId, via) {
        const documentedDocs = docs.filter((doc) => isTruthyFlag(doc.isDocumentedTest));
        const display = this.preferred(docs, tenantId);
        return {
            id: idString(display?._id),
            name: String(display?.Name || display?.Short_name || "").trim(),
            documented: documentedDocs.length > 0,
            exception: documentedDocs.length > 0
                && documentedDocs.every((doc) => this.isExceptionName(doc.Name) || this.isExceptionName(doc.Short_name)),
            via,
            names: this.namesOf("test", docs),
        };
    }

    resolveTestIds(ids, tenantId, via) {
        const entries = [];
        let unresolved = 0;
        for (const id of uniq(ids.map(idString).filter(Boolean))) {
            const docs = this.candidates("test", id, tenantId);
            if (docs.length) entries.push(this.testEntry(docs, tenantId, via));
            else unresolved += 1;
        }
        return { entries, unresolved };
    }

    /** Names are the primary source only for legacy records that carry no ids. */
    resolveTestNames(names, tenantId, via) {
        const entries = [];
        let unresolved = 0;
        for (const name of uniq(names.map((item) => String(item).trim()).filter(Boolean))) {
            const docs = this.byName("test", name, tenantId);
            if (docs.length) entries.push(this.testEntry(docs, tenantId, `${via} (by name)`));
            else unresolved += 1;
        }
        return { entries, unresolved };
    }

    /**
     * When some ids cannot be resolved, try the leftover names (names not already
     * explained by resolved items). Only accepted when every leftover name resolves
     * and there are at least as many leftover names as unresolved ids.
     */
    nameFallback(result, names, knownNames, tenantId, via, resolveName) {
        if (!result.unresolved) return result;
        const known = new Set(knownNames);
        const leftover = uniq(names.map((name) => String(name).trim()).filter((name) => name && !known.has(normName(name))));
        if (leftover.length < result.unresolved) return result;
        const resolved = leftover.map((name) => resolveName(name));
        if (resolved.some((item) => !item)) return result;
        return {
            entries: [...result.entries, ...resolved.flatMap((item) => item.entries)],
            unresolved: resolved.reduce((sum, item) => sum + item.unresolved, 0),
        };
    }

    resolveTestList(ids, names, tenantId, via) {
        const cleanIds = (ids || []).map(idString).filter(Boolean);
        const cleanNames = splitNames(names);
        if (!cleanIds.length) return this.resolveTestNames(cleanNames, tenantId, via);
        const result = this.resolveTestIds(cleanIds, tenantId, via);
        const known = result.entries.flatMap((entry) => entry.names);
        return this.nameFallback(result, cleanNames, known, tenantId, via, (name) => {
            const docs = this.byName("test", name, tenantId);
            return docs.length ? { entries: [this.testEntry(docs, tenantId, `${via} (by name)`)], unresolved: 0 } : null;
        });
    }

    resolvePanelDoc(panel, tenantId) {
        const via = `panel: ${panel?.name || "?"}`;
        return this.resolveTestList(panel?.testsId || [], panel?.tests || [], tenantId, via);
    }

    resolvePanelList(ids, names, tenantId, via) {
        const cleanIds = (ids || []).map(idString).filter(Boolean);
        const cleanNames = splitNames(names);
        const entries = [];
        let unresolved = 0;
        const known = [];

        if (cleanIds.length) {
            for (const id of uniq(cleanIds)) {
                const docs = this.candidates("panel", id, tenantId);
                if (!docs.length) {
                    unresolved += 1;
                    continue;
                }
                const panel = this.preferred(docs, tenantId);
                known.push(...this.namesOf("panel", docs));
                const members = this.resolvePanelDoc(panel, tenantId);
                entries.push(...members.entries);
                unresolved += members.unresolved;
            }
            const unresolvedPanels = { entries, unresolved };
            return this.nameFallback(unresolvedPanels, cleanNames, known, tenantId, via, (name) => this.resolvePanelByName(name, tenantId));
        }

        for (const name of uniq(cleanNames)) {
            const resolved = this.resolvePanelByName(name, tenantId);
            if (!resolved) unresolved += 1;
            else {
                entries.push(...resolved.entries);
                unresolved += resolved.unresolved;
            }
        }
        return { entries, unresolved };
    }

    resolvePanelByName(name, tenantId) {
        const docs = this.byName("panel", name, tenantId);
        if (!docs.length) return null;
        return this.resolvePanelDoc(this.preferred(docs, tenantId), tenantId);
    }

    resolvePackageDoc(pkg, tenantId) {
        const via = `package: ${pkg?.packageName || "?"}`;
        const tests = this.resolveTestList(pkg?.testIds || [], pkg?.testname || [], tenantId, via);
        const panels = this.resolvePanelList(pkg?.pannelIds || [], pkg?.pannelname || [], tenantId, via);
        return {
            entries: [...tests.entries, ...panels.entries],
            unresolved: tests.unresolved + panels.unresolved,
        };
    }

    resolvePackageByName(name, tenantId) {
        const docs = this.byName("package", name, tenantId);
        if (!docs.length) return null;
        return this.resolvePackageDoc(this.preferred(docs, tenantId), tenantId);
    }

    /** Any catalogue item by name: test, then panel, then package. */
    resolveAnyByName(name, tenantId) {
        const testDocs = this.byName("test", name, tenantId);
        if (testDocs.length) return { entries: [this.testEntry(testDocs, tenantId, "test (by name)")], unresolved: 0 };
        return this.resolvePanelByName(name, tenantId) || this.resolvePackageByName(name, tenantId);
    }

    /**
     * Resolves one booking row (or one accepted-barcode entry):
     * row = { ids: [{ id, collectionName }], names: [display names] }
     */
    resolveRow(row, tenantId) {
        const refs = Array.isArray(row?.ids) ? row.ids : [];
        const names = splitNames(row?.names);
        const entries = [];
        let unresolved = 0;
        let unresolvedTop = 0;
        const known = [];

        for (const ref of refs) {
            const id = idString(ref?.id);
            if (!id) continue;
            const kind = kindForCollection(ref?.collectionName);
            if (!kind) {
                unresolvedTop += 1;
                continue;
            }
            const docs = this.candidates(kind, id, tenantId);
            if (!docs.length) {
                unresolvedTop += 1;
                continue;
            }
            known.push(...this.namesOf(kind, docs));
            if (kind === "test") {
                const entry = this.testEntry(docs, tenantId, "test");
                entries.push(entry);
                known.push(...entry.names);
            } else if (kind === "panel") {
                const resolved = this.resolvePanelDoc(this.preferred(docs, tenantId), tenantId);
                entries.push(...resolved.entries);
                unresolved += resolved.unresolved;
            } else {
                const resolved = this.resolvePackageDoc(this.preferred(docs, tenantId), tenantId);
                entries.push(...resolved.entries);
                unresolved += resolved.unresolved;
            }
        }

        const hasIds = refs.some((ref) => idString(ref?.id));
        if (!hasIds) {
            for (const name of uniq(names)) {
                const resolved = this.resolveAnyByName(name, tenantId);
                if (!resolved) unresolved += 1;
                else {
                    entries.push(...resolved.entries);
                    unresolved += resolved.unresolved;
                }
            }
            return { entries, unresolved };
        }

        const top = this.nameFallback(
            { entries: [], unresolved: unresolvedTop },
            names,
            [...known, ...entries.flatMap((entry) => entry.names)],
            tenantId,
            "row",
            (name) => this.resolveAnyByName(name, tenantId)
        );
        return { entries: [...entries, ...top.entries], unresolved: unresolved + top.unresolved };
    }

    /** Collects every id a set of rows may need (several levels deep) and loads them in bulk. */
    async prefetch(rows, extraTestIds = []) {
        const refs = rows.flatMap((row) => (Array.isArray(row?.ids) ? row.ids : []));
        const byKind = { test: [...extraTestIds], panel: [], package: [] };
        for (const ref of refs) {
            const kind = kindForCollection(ref?.collectionName);
            if (kind) byKind[kind].push(idString(ref?.id));
        }
        await this.ensureIds("package", byKind.package);
        await this.ensureIds("panel", byKind.panel);

        const packages = byKind.package.map((id) => this.kinds.package.byId.get(idString(id))).filter(Boolean);
        const packageCopies = [...this.kinds.package.copies.values()]
            .flatMap((map) => byKind.package.flatMap((id) => map.get(idString(id)) || []));
        const allPackages = uniq([...packages, ...packageCopies]);
        await this.ensureIds("panel", allPackages.flatMap((pkg) => pkg.pannelIds || []));
        byKind.test.push(...allPackages.flatMap((pkg) => pkg.testIds || []));

        const panelIds = [...byKind.panel, ...allPackages.flatMap((pkg) => pkg.pannelIds || [])].map(idString);
        const panels = panelIds.map((id) => this.kinds.panel.byId.get(id)).filter(Boolean);
        const panelCopies = [...this.kinds.panel.copies.values()]
            .flatMap((map) => panelIds.flatMap((id) => map.get(id) || []));
        byKind.test.push(...uniq([...panels, ...panelCopies]).flatMap((panel) => panel.testsId || []));

        await this.ensureIds("test", byKind.test);
    }
}
