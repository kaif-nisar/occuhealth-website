/**
 * Removes the catalog data left behind by deleted labs.
 *
 * Why: deleting a lab (deleteAdminAndTenant) used to remove only the tenants document and its
 * users. The lab's tests, panels, packages, categories, units and sample types stayed in the
 * database, unreachable, and its categories even ended up on other labs' tests through
 * "Copy Test Assign".
 *
 * A lab counts as deleted when its tenantId has no tenants document, no user has that tenantId
 * and it has no bookings (a lab failing either check is skipped and reported).
 * Only the catalog collections below are cleaned; bookings, invoices, doctors, templates, etc.
 * are never touched (their counts are reported).
 *
 * Before deleting, super admin tests/panels whose category is not a super admin category are
 * moved to the super admin's category of the same name (created if missing), so nothing keeps
 * pointing at a deleted category.
 * An item still used by an existing lab (panel/package/booking/category reference) is kept.
 *
 * Usage (from the project root, uses MONGODB_URI from .env):
 *   node scripts/cleanup-deleted-labs.js                  # DRY RUN: shows what would be removed, writes nothing
 *   node scripts/cleanup-deleted-labs.js --apply          # saves every removed document to a backup collection, then removes
 *   node scripts/cleanup-deleted-labs.js --restore <backup_collection>   # puts everything back
 */
import "dotenv/config";
import mongoose from "mongoose";

const args = process.argv.slice(2);
const argValue = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
};
const APPLY = args.includes("--apply");
const RESTORE_COLLECTION = argValue("--restore");

// Deleted in this order (items before the categories/units/samples they use).
const CATALOG = ["testschemas", "pannels", "packages", "categorydbs", "unitdbs", "sampletypes"];
const BATCH = 500;
const MAX_ATTEMPTS = 6;

const isTransientError = (err) =>
    /ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EAI_AGAIN|socket|timed out|MongoNetwork|MongoServerSelection|PoolCleared|connection/i
        .test(`${err?.name} ${err?.code} ${err?.message}`);
const withRetry = async (label, fn) => {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (!isTransientError(err) || attempt >= MAX_ATTEMPTS) throw err;
            console.log(`\n  ${label}: network error (${err.code || err.name}), retry ${attempt}/${MAX_ATTEMPTS - 1}`);
            await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
        }
    }
};
const chunks = (list, size) => {
    const out = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
};
const normalizeName = (name) => (typeof name === "string" ? name.trim().toLowerCase() : "");

const restore = async (db, name) => {
    if (!/^backup_deleted_labs_\d{14}$/.test(name)) throw new Error("--restore must name a backup_deleted_labs_<timestamp> collection.");
    const backup = db.collection(name);
    const total = await backup.countDocuments();
    if (!total) throw new Error(`Backup collection '${name}' is empty or does not exist.`);
    console.log(`Restoring from ${name} (${total} entries) ...`);

    const restored = {};
    for (const coll of [...CATALOG].reverse()) {
        const docs = await backup.find({ type: "deleted", coll }).toArray();
        for (const part of chunks(docs, BATCH)) {
            try {
                await withRetry("restore", () => db.collection(coll).insertMany(part.map((e) => e.doc), { ordered: false }));
            } catch (err) {
                if (err?.code !== 11000) throw err; // already back
            }
        }
        if (docs.length) restored[coll] = docs.length;
    }
    let categoriesPutBack = 0;
    for await (const entry of backup.find({ type: "superAdminCategory" })) {
        await withRetry("restore category", () => db.collection(entry.coll).updateOne({ _id: entry.itemId }, { $set: { category: entry.oldCategory } }));
        categoriesPutBack++;
    }
    let createdRemoved = 0;
    for await (const entry of backup.find({ type: "createdCategory" })) {
        const usedBy = { "category._id": { $in: [entry.categoryId, String(entry.categoryId)] } };
        const inUse = (await db.collection("testschemas").countDocuments(usedBy)) + (await db.collection("pannels").countDocuments(usedBy));
        if (!inUse) {
            await withRetry("remove category", () => db.collection("categorydbs").deleteOne({ _id: entry.categoryId }));
            createdRemoved++;
        }
    }
    console.log({ restored, superAdminCategoriesPutBack: categoriesPutBack, createdCategoriesRemoved: createdRemoved });
};

const main = async () => {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set (.env).");
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
    const db = mongoose.connection.db;
    console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name}`);

    if (RESTORE_COLLECTION) return restore(db, RESTORE_COLLECTION);

    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const backupName = `backup_deleted_labs_${stamp}`;
    const backup = db.collection(backupName);

    // ---- 1. Which labs are deleted ----
    const liveTenantIds = new Set((await db.collection("tenants").find({}, { projection: { _id: 1 } }).toArray()).map((t) => String(t._id)));
    const candidates = new Set();
    for (const coll of CATALOG) {
        (await db.collection(coll).distinct("tenantId", { tenantId: { $ne: null } }))
            .forEach((id) => { if (id && !liveTenantIds.has(String(id))) candidates.add(String(id)); });
    }
    const candidateOids = [...candidates].map((id) => new mongoose.Types.ObjectId(id));
    const withUsers = new Set((await db.collection("users").distinct("tenantId", { tenantId: { $in: candidateOids } })).map(String));
    (await db.collection("users").find({ _id: { $in: candidateOids } }, { projection: { _id: 1 } }).toArray()).forEach((u) => withUsers.add(String(u._id)));
    const withBookings = new Set((await db.collection("testbookings").distinct("tenantId", { tenantId: { $in: candidateOids } })).map(String));
    const deletedLabIds = [...candidates].filter((id) => !withUsers.has(id) && !withBookings.has(id));
    const skippedLabs = [...candidates].filter((id) => withUsers.has(id) || withBookings.has(id));
    const deletedOids = deletedLabIds.map((id) => new mongoose.Types.ObjectId(id));
    const inDeletedLab = { tenantId: { $in: deletedOids } };
    const notInDeletedLab = { tenantId: { $nin: deletedOids } };
    console.log(`Labs without tenants document: ${candidates.size} | treated as deleted: ${deletedLabIds.length} | skipped (users or bookings left): ${skippedLabs.length}`);

    const idsIn = async (coll) => (await db.collection(coll).find(inDeletedLab, { projection: { _id: 1 } }).toArray()).map((d) => d._id);
    const deletedCategoryIds = await idsIn("categorydbs");
    const deletedCategorySet = new Set(deletedCategoryIds.map(String));

    // ---- 2. Super admin items: category must be a super admin category ----
    const superAdminCategories = await db.collection("categorydbs").find({ tenantId: null }).toArray();
    const saCategoryById = new Map(superAdminCategories.map((c) => [String(c._id), c]));
    const saCategoryByOwnerName = new Map();
    const maxOrderByOwner = new Map();
    const indexSaCategory = (c) => {
        const owner = String(c.createdBy);
        const key = `${owner}|${normalizeName(c.category)}`;
        if (!saCategoryByOwnerName.has(key)) saCategoryByOwnerName.set(key, c);
        if (Number(c.orderId) > (maxOrderByOwner.get(owner) || 0)) maxOrderByOwner.set(owner, Number(c.orderId));
    };
    superAdminCategories.forEach(indexSaCategory);

    const saStats = { checked: 0, alreadyCorrect: 0, movedToSuperAdminCategory: 0, superAdminCategoriesCreated: 0, noCategoryName: 0 };
    const saSamples = [];
    for (const coll of ["testschemas", "pannels"]) {
        const items = await db.collection(coll).find({ tenantId: null, createdByRole: "superAdmin" }, { projection: { _id: 1, Name: 1, name: 1, createdBy: 1, category: 1 } }).toArray();
        for (const item of items) {
            saStats.checked++;
            const cat = Array.isArray(item.category) ? item.category[0] : item.category;
            const catId = cat && typeof cat === "object" && cat._id ? String(cat._id) : null;
            const current = catId ? saCategoryById.get(catId) : null;
            if (current && String(current.createdBy) === String(item.createdBy)) {
                saStats.alreadyCorrect++;
                continue;
            }
            const name = (cat && typeof cat === "object" ? cat.category : typeof cat === "string" ? cat : "") || "";
            if (!name.trim()) {
                saStats.noCategoryName++;
                continue;
            }
            const owner = String(item.createdBy);
            let target = saCategoryByOwnerName.get(`${owner}|${normalizeName(name)}`);
            if (!target) {
                const nextOrder = (maxOrderByOwner.get(owner) || 0) + 1;
                target = {
                    _id: new mongoose.Types.ObjectId(),
                    orderId: nextOrder,
                    category: name.trim(),
                    tenantId: null,
                    createdBy: item.createdBy,
                    isBaseCategory: true,
                    purchasedFromBaseCategory: false,
                    originalCategoryId: null,
                    createdByRole: "superAdmin",
                    __v: 0,
                };
                if (APPLY) {
                    await withRetry("create category", () => db.collection("categorydbs").insertOne(target));
                    await withRetry("backup", () => backup.insertOne({ type: "createdCategory", categoryId: target._id, at: new Date() }));
                }
                indexSaCategory(target);
                saCategoryById.set(String(target._id), target);
                saStats.superAdminCategoriesCreated++;
            }
            saStats.movedToSuperAdminCategory++;
            if (saSamples.length < 20) saSamples.push({ [coll === "pannels" ? "panel" : "test"]: item.Name || item.name, oldCategory: name, oldCategoryWasDeletedLab: deletedCategorySet.has(catId || ""), newCategoryId: String(target._id) });
            if (APPLY) {
                await withRetry("backup", () => backup.insertOne({ type: "superAdminCategory", coll, itemId: item._id, oldCategory: item.category ?? null, at: new Date() }));
                const { __v, ...snapshot } = target;
                await withRetry("update", () => db.collection(coll).updateOne({ _id: item._id }, { $set: { category: snapshot } }));
            }
        }
    }

    // ---- 3. Items of deleted labs still used by existing data are kept ----
    const deletedTests = await idsIn("testschemas");
    const deletedPanels = await idsIn("pannels");
    const deletedPackages = await idsIn("packages");
    const protectedIds = new Set();
    const protect = (ids) => ids.forEach((id) => protectedIds.add(String(id)));
    const deletedTestSet = new Set(deletedTests.map(String));
    const deletedPanelSet = new Set(deletedPanels.map(String));
    const deletedItemSet = new Set([...deletedTests, ...deletedPanels, ...deletedPackages].map(String));

    for (const p of await db.collection("pannels").find({ ...notInDeletedLab, testsId: { $in: deletedTests } }, { projection: { testsId: 1 } }).toArray()) {
        protect((p.testsId || []).filter((id) => deletedTestSet.has(String(id))));
    }
    for (const p of await db.collection("packages").find({ ...notInDeletedLab, $or: [{ testIds: { $in: deletedTests } }, { pannelIds: { $in: deletedPanels } }] }, { projection: { testIds: 1, pannelIds: 1 } }).toArray()) {
        protect([...(p.testIds || []), ...(p.pannelIds || [])].filter((id) => deletedTestSet.has(String(id)) || deletedPanelSet.has(String(id))));
    }
    const deletedItemIds = [...deletedTests, ...deletedPanels, ...deletedPackages];
    for (const part of chunks(deletedItemIds, 2000)) {
        for await (const b of db.collection("testbookings").find({ ...notInDeletedLab, "tableData.ids.id": { $in: part } }, { projection: { "tableData.ids.id": 1 } })) {
            (b.tableData || []).forEach((row) => (row.ids || []).forEach((ref) => { if (deletedItemSet.has(String(ref.id))) protectedIds.add(String(ref.id)); }));
        }
    }
    const categoryUse = { ...notInDeletedLab, "category._id": { $in: [...deletedCategoryIds, ...deletedCategoryIds.map(String)] } };
    for (const coll of ["testschemas", "pannels"]) {
        // In a dry run the super admin items above were not moved yet: they are not counted as users.
        const query = APPLY ? categoryUse : { ...categoryUse, tenantId: { $nin: [...deletedOids, null] } };
        for (const item of await db.collection(coll).find(query, { projection: { "category._id": 1 } }).toArray()) {
            protectedIds.add(String(item.category._id));
        }
    }

    // ---- 4. Remove (with full backup) ----
    const removed = {};
    const kept = {};
    for (const coll of CATALOG) {
        const docs = await db.collection(coll).find(inDeletedLab).toArray();
        const toRemove = docs.filter((d) => !protectedIds.has(String(d._id)));
        kept[coll] = docs.length - toRemove.length;
        removed[coll] = toRemove.length;
        if (!APPLY) continue;
        for (const part of chunks(toRemove, BATCH)) {
            await withRetry("backup", () => backup.insertMany(part.map((doc) => ({ type: "deleted", coll, doc, at: new Date() }))));
            await withRetry("delete", () => db.collection(coll).deleteMany({ _id: { $in: part.map((d) => d._id) }, ...inDeletedLab }));
        }
    }

    // ---- Report ----
    const otherData = {};
    for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
        if (CATALOG.includes(name) || name.startsWith("backup_") || name === "tenants" || name === "users") continue;
        try {
            const n = await db.collection(name).countDocuments(inDeletedLab);
            if (n) otherData[name] = n;
        } catch { /* views */ }
    }

    console.log("\n===== SUMMARY =====");
    console.log("Super admin tests/panels category check:", saStats);
    if (saSamples.length) console.log("Super admin items moved:", JSON.stringify(saSamples, null, 2));
    console.log(`Deleted labs: ${deletedLabIds.length}`);
    if (skippedLabs.length) console.log("Skipped labs (users or bookings still present):", skippedLabs.map((id) => `${id}${withUsers.has(id) ? " users" : ""}${withBookings.has(id) ? " bookings" : ""}`));
    console.log(APPLY ? "Removed:" : "Would remove:", removed);
    console.log("Kept (still used by an existing lab):", kept);
    console.log("Other data of deleted labs, NOT touched:", otherData);
    if (APPLY) console.log(`\nDONE. Removed documents saved in '${backupName}'. Undo: node scripts/cleanup-deleted-labs.js --restore ${backupName}`);
    else console.log("\nDRY RUN only. Nothing was written. Run with --apply to remove.");
};

main()
    .catch((err) => {
        console.error("\nCLEANUP FAILED:", err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
