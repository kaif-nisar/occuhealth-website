/**
 * One-time repair of chain prices saved before the Assign Price rules were enforced.
 *
 * Rule (see commission.controller.js): a franchisee-level user may never pay LESS for an item
 * than its parent (createdBy || parentUser) pays — otherwise the parent earns nothing on that
 * user's bookings (bookingFinance skips a negative commission).
 *
 * For every test / panel / package, users are processed from the top of the chain down; a user
 * paying less than its parent is raised to exactly the parent's price (margin 0), and the raise
 * flows on to its own users. Nothing is ever lowered. When the parent's own price is above the
 * item's MRP the user is NOT raised (that would exceed the MRP) and the case is only reported:
 * the parent's price has to be corrected first.
 *
 * Usage (from the project root, uses MONGODB_URI from .env):
 *   node scripts/repair-price-chain.js                    # DRY RUN: shows what would change, writes nothing
 *   node scripts/repair-price-chain.js --apply            # backs up the old prices to a DB collection, then fixes
 *   node scripts/repair-price-chain.js --restore <backup_collection>   # puts the old prices back
 *   Option: --tenant <tenantId>   (only one lab)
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
const TENANT = argValue("--tenant");

const ITEM_COLLECTIONS = [
    { coll: "testschemas", label: "test", nameField: "Name" },
    { coll: "pannels", label: "panel", nameField: "name" },
    { coll: "packages", label: "package", nameField: "packageName" },
];
const round2 = (n) => Math.round(Number(n) * 100) / 100;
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

const restore = async (db, name) => {
    if (!/^backup_price_chain_\d{14}$/.test(name)) throw new Error("--restore must name a backup_price_chain_<timestamp> collection.");
    const backup = db.collection(name);
    const total = await backup.countDocuments();
    if (!total) throw new Error(`Backup collection '${name}' is empty or does not exist.`);
    console.log(`Restoring ${total} price entries from ${name} ...`);
    let restored = 0;
    const byColl = new Map();
    for await (const b of backup.find({}).sort({ _id: 1 })) {
        if (!byColl.has(b.coll)) byColl.set(b.coll, []);
        // Only if the entry still holds the repaired price (a later manual change wins)
        byColl.get(b.coll).push({
            updateOne: {
                filter: { _id: b.itemId },
                update: { $set: { "assignedPrices.$[e].price": b.oldPrice, "assignedPrices.$[e].commission": b.oldCommission ?? 0, "assignedPrices.$[e].assignedAt": b.oldAssignedAt } },
                arrayFilters: [{ "e.userId": b.userId, "e.price": b.newPrice }],
            },
        });
    }
    for (const [coll, ops] of byColl) {
        for (let i = 0; i < ops.length; i += 500) {
            const chunk = ops.slice(i, i + 500);
            restored += (await withRetry(`restore ${coll}`, () => db.collection(coll).bulkWrite(chunk, { ordered: true }))).modifiedCount;
        }
    }
    console.log(`Restore finished. Items changed back: ${restored}`);
};

const main = async () => {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set (.env).");
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
    const db = mongoose.connection.db;
    console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name}`);
    if (RESTORE_COLLECTION) return restore(db, RESTORE_COLLECTION);
    console.log(APPLY ? "MODE: APPLY (changes will be written)" : "MODE: DRY RUN (nothing will be written)");

    const users = await db.collection("users").find({}, { projection: { username: 1, role: 1, createdBy: 1, parentUser: 1 } }).toArray();
    const userById = new Map(users.map((u) => [String(u._id), u]));
    const parentOf = (userId) => {
        const u = userById.get(userId);
        return u ? String(u.createdBy || u.parentUser || "") : "";
    };
    const isChainUser = (userId) => {
        const u = userById.get(userId);
        return Boolean(u) && u.role !== "admin" && u.role !== "staff";
    };
    const depthOf = (userId) => {
        let depth = 0;
        let id = userId;
        const seen = new Set();
        while (id && isChainUser(id) && !seen.has(id) && depth < 20) { seen.add(id); id = parentOf(id); depth++; }
        return depth;
    };

    const backupName = `backup_price_chain_${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
    const backupColl = APPLY ? db.collection(backupName) : null;
    const stats = { itemsScanned: 0, itemsChanged: 0, pricesRaised: 0, directFixes: 0, cascadedFixes: 0, skippedParentAboveMrp: 0, totalRaiseAmount: 0 };
    const perParent = new Map();
    const samples = [];
    const aboveMrpSamples = [];

    for (const { coll, label, nameField } of ITEM_COLLECTIONS) {
        const filter = { "assignedPrices.1": { $exists: true }, ...(TENANT ? { tenantId: new mongoose.Types.ObjectId(TENANT) } : {}) };
        const pending = [];
        const flush = async () => {
            if (!pending.length) return;
            const batch = pending.splice(0);
            if (APPLY) {
                const backups = batch.flatMap((p) => p.raises.map((r) => ({
                    coll, itemId: p.itemId, userId: r.userId, oldPrice: r.oldPrice, newPrice: r.newPrice,
                    oldCommission: r.oldCommission, oldAssignedAt: r.oldAssignedAt, savedAt: new Date(),
                })));
                await withRetry("backup", () => backupColl.insertMany(backups, { ordered: true }));
                await withRetry(`write ${coll}`, () => db.collection(coll).bulkWrite(batch.map((p) => p.op), { ordered: true }));
            }
        };

        for await (const doc of db.collection(coll).find(filter, { projection: { [nameField]: 1, final_price: 1, assignedPrices: 1, tenantId: 1 } })) {
            stats.itemsScanned++;
            const mrp = Number(doc.final_price) > 0 ? round2(doc.final_price) : 0;
            const entries = (doc.assignedPrices || []).filter((e) => e && e.userId != null && Number.isFinite(Number(e.price)));
            const priceOf = new Map(entries.map((e) => [String(e.userId), round2(e.price)]));
            const originalOf = new Map(priceOf);
            // top of the chain first, so a raise flows down
            const ordered = entries.map((e) => String(e.userId)).filter(isChainUser).sort((a, b) => depthOf(a) - depthOf(b));
            const raises = [];
            for (const userId of ordered) {
                const parentId = parentOf(userId);
                if (!isChainUser(parentId) || !priceOf.has(parentId)) continue;
                const parentPrice = priceOf.get(parentId);
                const own = priceOf.get(userId);
                if (own >= parentPrice) continue;
                if (mrp > 0 && parentPrice > mrp) {
                    stats.skippedParentAboveMrp++;
                    if (aboveMrpSamples.length < 5) aboveMrpSamples.push({ [label]: doc[nameField], mrp, parent: userById.get(parentId)?.username, parentPrice, user: userById.get(userId)?.username, userPrice: own });
                    continue;
                }
                const entry = entries.find((e) => String(e.userId) === userId);
                // cascaded = below its parent only because this run raised the parent
                const cascaded = parentPrice !== originalOf.get(parentId) && own >= originalOf.get(parentId);
                raises.push({ userId: entry.userId, oldPrice: entry.price, newPrice: parentPrice, oldCommission: entry.commission, oldAssignedAt: entry.assignedAt, cascaded });
                priceOf.set(userId, parentPrice);
                stats.totalRaiseAmount += parentPrice - own;
                if (cascaded) stats.cascadedFixes++; else stats.directFixes++;
                const parentName = userById.get(parentId)?.username || parentId;
                perParent.set(parentName, (perParent.get(parentName) || 0) + 1);
                const kind = cascaded ? "cascaded" : "direct";
                if (samples.filter((s) => s.kind === kind).length < 4) {
                    samples.push({ kind, [label]: doc[nameField], mrp, parent: parentName, parentPriceBefore: originalOf.get(parentId), parentPriceAfter: parentPrice, user: userById.get(userId)?.username, from: own, to: parentPrice });
                }
            }
            if (!raises.length) continue;
            stats.itemsChanged++;
            stats.pricesRaised += raises.length;
            const $set = {};
            const arrayFilters = [];
            const at = new Date();
            raises.forEach((r, i) => {
                $set[`assignedPrices.$[r${i}].price`] = r.newPrice;
                $set[`assignedPrices.$[r${i}].commission`] = 0;
                $set[`assignedPrices.$[r${i}].assignedAt`] = at;
                // only if the entry still holds the price this run read
                arrayFilters.push({ [`r${i}.userId`]: r.userId, [`r${i}.price`]: r.oldPrice });
            });
            pending.push({ itemId: doc._id, raises, op: { updateOne: { filter: { _id: doc._id }, update: { $set }, arrayFilters } } });
            if (pending.length >= 100) await flush();
        }
        await flush();
    }

    stats.totalRaiseAmount = round2(stats.totalRaiseAmount);
    console.log("\n===== SUMMARY =====");
    console.log(stats);
    console.log("Raised prices per parent (top 15):", Object.fromEntries([...perParent].sort((a, b) => b[1] - a[1]).slice(0, 15)));
    console.log("Samples:", JSON.stringify(samples, null, 2));
    if (aboveMrpSamples.length) console.log("Not fixed — parent's own price is above MRP (correct the parent first):", JSON.stringify(aboveMrpSamples, null, 2));
    if (APPLY) console.log(`\nDONE. Old prices saved in '${backupName}'. Undo: node scripts/repair-price-chain.js --restore ${backupName}`);
    else console.log("\nDRY RUN only. Nothing was written. Run with --apply to fix.");
};

main()
    .catch((err) => {
        console.error("\nREPAIR FAILED:", err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
