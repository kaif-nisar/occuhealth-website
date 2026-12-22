/**
 * One-time repair of test / panel categories that do not belong to the test's own lab.
 *
 * Why: a test or panel stores a copy of its category object. Tests assigned by the super admin,
 * and especially tests copied from one lab to another ("Copy Test Assign"), kept the category of
 * the SOURCE owner (the super admin's category or the other lab's category). The lab then sees,
 * in Edit Test / Edit Panel, a category that its own Category page does not have, and reports
 * cannot match it to the lab's category.
 *
 * For every test and panel that belongs to a lab (tenantId set), its category is mapped onto the
 * lab's own category, in this order:
 *   1. already one of the lab's categories (only the stored name is refreshed if it is stale)
 *   2. the lab's copy of that category (originalCategoryId)
 *   3. the source is another lab's copy -> the lab's copy of the same original
 *   4. a lab category with the same name (case-insensitive)
 *   5. none found -> the category is created in the lab (copy of the source), so it shows on the
 *      lab's Category page.
 * Super admin tests/panels (tenantId null) are not touched. Tests/panels of a deleted lab (no
 * tenants document any more) are only counted, unless --include-deleted-labs is given.
 *
 * Usage (from the project root, uses MONGODB_URI from .env):
 *   node scripts/repair-tenant-categories.js                  # DRY RUN: shows what would change, writes nothing
 *   node scripts/repair-tenant-categories.js --apply          # backs up old categories to a DB collection, then fixes
 *   node scripts/repair-tenant-categories.js --restore <backup_collection>   # puts the old categories back
 *   Option: --tenant <tenantId>   (only one lab)
 *   Option: --include-deleted-labs   (also fix items whose lab no longer exists)
 */
import "dotenv/config";
import mongoose from "mongoose";
import {
    addToTenantCategoryIndex,
    buildTenantCategoryIndex,
    extractCategoryRef,
    matchTenantCategory,
    toCategorySnapshot,
} from "../src/utils/tenantCategory.js";

const args = process.argv.slice(2);
const argValue = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
};
const APPLY = args.includes("--apply");
const RESTORE_COLLECTION = argValue("--restore");
const TENANT = argValue("--tenant");
const INCLUDE_DELETED_LABS = args.includes("--include-deleted-labs");

const ITEM_COLLECTIONS = [
    { coll: "testschemas", label: "test", nameField: "Name" },
    { coll: "pannels", label: "panel", nameField: "name" },
];
const MAX_ATTEMPTS = 6;
const MAX_SAMPLES = 25;
const MAX_SAMPLES_PER_ACTION = 8;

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

const restore = async (db, name) => {
    if (!/^backup_tenant_categories_\d{14}$/.test(name)) {
        throw new Error("--restore must name a backup_tenant_categories_<timestamp> collection.");
    }
    const backup = db.collection(name);
    const total = await backup.countDocuments();
    if (!total) throw new Error(`Backup collection '${name}' is empty or does not exist.`);
    console.log(`Restoring from ${name} (${total} entries) ...`);

    let restoredItems = 0;
    for await (const entry of backup.find({ type: "item" })) {
        await withRetry("restore item", () => db.collection(entry.coll).updateOne(
            { _id: entry.itemId },
            { $set: { category: entry.oldCategory } },
        ));
        restoredItems++;
    }

    // Remove the categories this repair created, unless something uses them again.
    let removedCategories = 0;
    let keptCategories = 0;
    for await (const entry of backup.find({ type: "createdCategory" })) {
        const usedBy = { tenantId: entry.tenantId, "category._id": { $in: [entry.categoryId, String(entry.categoryId)] } };
        const inUse = (await db.collection("testschemas").countDocuments(usedBy)) +
            (await db.collection("pannels").countDocuments(usedBy));
        if (inUse) {
            keptCategories++;
            continue;
        }
        await withRetry("remove category", () => db.collection("categorydbs").deleteOne({ _id: entry.categoryId }));
        removedCategories++;
    }
    console.log({ restoredItems, removedCategories, keptCategoriesStillInUse: keptCategories });
};

const main = async () => {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set (.env).");
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
    const db = mongoose.connection.db;
    console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name}`);

    if (RESTORE_COLLECTION) return restore(db, RESTORE_COLLECTION);

    const tenantFilter = TENANT ? { tenantId: new mongoose.Types.ObjectId(TENANT) } : { tenantId: { $ne: null } };

    // All categories: per-lab indexes + lookup of any category by id (the "source" category).
    const allCategories = await db.collection("categorydbs").find({}).toArray();
    const categoryById = new Map(allCategories.map((c) => [String(c._id), c]));
    const indexByTenant = new Map();
    allCategories.forEach((c) => {
        if (!c.tenantId) return;
        const key = String(c.tenantId);
        if (!indexByTenant.has(key)) indexByTenant.set(key, buildTenantCategoryIndex());
        addToTenantCategoryIndex(indexByTenant.get(key), c);
    });
    const tenantIndex = (tenantId) => {
        const key = String(tenantId);
        if (!indexByTenant.has(key)) indexByTenant.set(key, buildTenantCategoryIndex());
        return indexByTenant.get(key);
    };

    // Lab admin user, used as createdBy of a category this repair has to create.
    const tenants = await db.collection("tenants").find({}, { projection: { name: 1, "adminDetails.userId": 1 } }).toArray();
    const tenantById = new Map(tenants.map((t) => [String(t._id), t]));
    const labName = (id) => tenantById.get(String(id))?.name || `${id} (deleted lab)`;

    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const backupName = `backup_tenant_categories_${stamp}`;
    const backup = db.collection(backupName);

    const stats = {
        checked: 0,
        alreadyCorrect: 0,
        staleNameRefreshed: 0,
        remappedFromOtherOwner: 0,
        "  ...of which super admin's category": 0,
        "  ...of which another lab's category": 0,
        remappedFromMissingCategory: 0,
        categoriesCreated: 0,
        noCategoryAtAll: 0,
        skippedDeletedLab: 0,
    };
    const deletedLabs = new Map();
    const perTenant = new Map();
    const samplesByAction = new Map();
    const noCategorySamples = [];
    const createdCategories = [];

    const bump = (tenantId) => perTenant.set(String(tenantId), (perTenant.get(String(tenantId)) || 0) + 1);

    for (const { coll, label, nameField } of ITEM_COLLECTIONS) {
        const collection = db.collection(coll);
        const total = await collection.countDocuments(tenantFilter);
        console.log(`\nChecking ${total} ${label}s ...`);
        const pending = [];

        const flush = async () => {
            if (!pending.length) return;
            const batch = pending.splice(0);
            if (APPLY) {
                await withRetry("backup", () => backup.insertMany(batch.map((p) => ({
                    type: "item", coll, itemId: p.itemId, tenantId: p.tenantId, oldCategory: p.oldCategory, at: new Date(),
                }))));
                await withRetry("update", () => collection.bulkWrite(batch.map((p) => p.op), { ordered: false }));
            }
        };

        const cursor = collection.find(tenantFilter, { projection: { _id: 1, tenantId: 1, createdBy: 1, category: 1, [nameField]: 1 } });
        for await (const doc of cursor) {
            if (!INCLUDE_DELETED_LABS && !tenantById.has(String(doc.tenantId))) {
                stats.skippedDeletedLab++;
                deletedLabs.set(String(doc.tenantId), (deletedLabs.get(String(doc.tenantId)) || 0) + 1);
                continue;
            }
            stats.checked++;
            const index = tenantIndex(doc.tenantId);
            const ref = extractCategoryRef(doc.category);

            if (!ref.id && !ref.name) {
                stats.noCategoryAtAll++;
                if (noCategorySamples.length < MAX_SAMPLES) noCategorySamples.push({ [label]: doc[nameField], id: String(doc._id), lab: labName(doc.tenantId) });
                continue;
            }

            const sourceDoc = ref.id ? categoryById.get(ref.id) || null : null;
            let target = matchTenantCategory(index, ref, sourceDoc);
            let action;

            if (target && ref.id && String(target._id) === ref.id) {
                if (String(target.category || "").trim() === ref.name) {
                    stats.alreadyCorrect++;
                    continue;
                }
                action = "stale name refreshed";
                stats.staleNameRefreshed++;
            } else if (target) {
                action = sourceDoc ? "moved to own category (was another owner's)" : "moved to own category (old category missing)";
                if (sourceDoc) {
                    stats.remappedFromOtherOwner++;
                    stats[sourceDoc.tenantId ? "  ...of which another lab's category" : "  ...of which super admin's category"]++;
                } else stats.remappedFromMissingCategory++;
            } else {
                // Create the category in this lab.
                const name = (typeof sourceDoc?.category === "string" && sourceDoc.category.trim()) || ref.name;
                const baseCategoryId = sourceDoc ? (sourceDoc.originalCategoryId || sourceDoc._id) : null;
                index.maxOrderId += 1;
                const tenant = tenantById.get(String(doc.tenantId));
                target = {
                    _id: new mongoose.Types.ObjectId(),
                    orderId: index.maxOrderId,
                    category: name,
                    tenantId: doc.tenantId,
                    createdBy: tenant?.adminDetails?.userId || doc.createdBy || null,
                    isBaseCategory: false,
                    purchasedFromBaseCategory: Boolean(baseCategoryId),
                    originalCategoryId: baseCategoryId,
                    createdByRole: sourceDoc?.createdByRole === "superAdmin" ? "superAdmin" : "admin",
                    __v: 0,
                };
                if (APPLY) {
                    await withRetry("create category", () => db.collection("categorydbs").insertOne(target));
                    await withRetry("backup", () => backup.insertOne({ type: "createdCategory", categoryId: target._id, tenantId: doc.tenantId, at: new Date() }));
                }
                addToTenantCategoryIndex(index, target);
                categoryById.set(String(target._id), target);
                stats.categoriesCreated++;
                createdCategories.push({ lab: labName(doc.tenantId), category: name });
                action = "category created in lab";
            }
            bump(doc.tenantId);
            if (!samplesByAction.has(action)) samplesByAction.set(action, []);
            const bucket = samplesByAction.get(action);
            if (bucket.length < MAX_SAMPLES_PER_ACTION) {
                bucket.push({
                    [label]: doc[nameField],
                    lab: labName(doc.tenantId),
                    oldCategory: ref.name || ref.id,
                    oldOwner: sourceDoc ? (sourceDoc.tenantId ? `lab ${sourceDoc.tenantId}` : "super admin") : (ref.id ? "not found" : "-"),
                    newCategory: target.category,
                    action,
                });
            }
            pending.push({
                itemId: doc._id,
                tenantId: doc.tenantId,
                oldCategory: doc.category ?? null,
                op: { updateOne: { filter: { _id: doc._id }, update: { $set: { category: toCategorySnapshot(target) } } } },
            });
            if (pending.length >= 200) await flush();
        }
        await flush();
    }

    console.log("\n===== SUMMARY =====");
    console.log(stats);
    console.log("Items fixed per lab:", Object.fromEntries([...perTenant].sort((a, b) => b[1] - a[1]).map(([id, n]) => [labName(id), n])));
    if (deletedLabs.size) console.log(`Skipped items of ${deletedLabs.size} deleted labs (no tenants document):`, Object.fromEntries(deletedLabs));
    if (createdCategories.length) console.log("Categories created in labs:", JSON.stringify(createdCategories, null, 2));
    console.log("Samples per action:", JSON.stringify(Object.fromEntries(samplesByAction), null, 2));
    if (noCategorySamples.length) console.log("Items with no category at all (not changed, set one in Edit Test/Panel):", JSON.stringify(noCategorySamples, null, 2));
    if (APPLY) console.log(`\nDONE. Old categories saved in '${backupName}'. Undo: node scripts/repair-tenant-categories.js --restore ${backupName}`);
    else console.log("\nDRY RUN only. Nothing was written. Run with --apply to fix.");
};

main()
    .catch((err) => {
        console.error("\nREPAIR FAILED:", err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
