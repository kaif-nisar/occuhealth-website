import mongoose from "mongoose";
import { Tenant } from "../../models/tenant.model.js";
import { idString } from "./catalogResolver.js";
import { LINKED_COLLECTIONS, collectionLabel } from "./registry.js";
import { RECOMMENDED_INDEXES, ensureRecommendedIndexes, getRecommendedIndexStatus, hasIndexNamedOrKey, listIndexesSafe } from "./indexes.js";

/*
 * Read-only database insights for the Data Cleanup page, plus the Optimize job
 * (create recommended indexes, compact collections, clear query plan caches).
 */

const HEX24 = /^[a-f0-9]{24}$/i;
const OVERVIEW_TTL_MS = 60 * 1000;
const TENANT_TTL_MS = 5 * 60 * 1000;
const cache = new Map();

const db = () => {
    const database = mongoose.connection?.db;
    if (!database) throw new Error("Database is not connected.");
    return database;
};

async function cached(key, ttl, loader, { refresh = false } = {}) {
    const hit = cache.get(key);
    if (!refresh && hit && Date.now() - hit.at < ttl) return hit.value;
    const value = await loader();
    cache.set(key, { at: Date.now(), value });
    return value;
}

export function invalidateInsights() {
    cache.clear();
}

const safe = async (fn, fallback = null) => {
    try {
        return await fn();
    } catch {
        return fallback;
    }
};

export function parseVersion(version) {
    const [major = 0, minor = 0] = String(version || "").split(".").map((part) => Number.parseInt(part, 10) || 0);
    return { major, minor, atLeast: (maj, min = 0) => major > maj || (major === maj && minor >= min) };
}

export async function getServerInfo() {
    const database = db();
    const build = await safe(() => database.admin().command({ buildInfo: 1 }), {});
    const hello = await safe(() => database.admin().command({ hello: 1 }), null)
        || await safe(() => database.admin().command({ isMaster: 1 }), {});
    const status = await safe(() => database.admin().command({ serverStatus: 1, repl: 0, metrics: 0, locks: 0 }), null);
    const wt = status?.wiredTiger?.cache || {};
    return {
        version: build?.version || "unknown",
        storageEngine: status?.storageEngine?.name || "",
        replicaSet: hello?.setName || null,
        isPrimary: hello?.isWritablePrimary ?? hello?.ismaster ?? null,
        uptimeSeconds: status?.uptime ?? null,
        connections: status?.connections ? { current: status.connections.current, available: status.connections.available } : null,
        cache: status?.wiredTiger
            ? {
                configuredBytes: wt["maximum bytes configured"] ?? null,
                usedBytes: wt["bytes currently in the cache"] ?? null,
                dirtyBytes: wt["tracked dirty bytes in the cache"] ?? null,
            }
            : null,
        memory: status?.mem ? { residentMB: status.mem.resident, virtualMB: status.mem.virtual } : null,
    };
}

/** Database-level sizes and the disk the database lives on. */
export async function getStorageSnapshot() {
    const database = db();
    let stats = await safe(() => database.command({ dbStats: 1, scale: 1, freeStorage: 1 }), null);
    if (!stats) stats = await database.command({ dbStats: 1, scale: 1 });
    const storageSize = stats.storageSize || 0;
    const indexSize = stats.indexSize || 0;
    return {
        at: new Date(),
        database: database.databaseName,
        collections: stats.collections || 0,
        objects: stats.objects || 0,
        dataSize: stats.dataSize || 0,
        storageSize,
        indexSize,
        totalSize: stats.totalSize ?? storageSize + indexSize,
        reusableSize: stats.totalFreeStorageSize ?? ((stats.freeStorageSize || 0) + (stats.indexFreeStorageSize || 0)),
        fsUsedSize: stats.fsUsedSize ?? null,
        fsTotalSize: stats.fsTotalSize ?? null,
    };
}

async function collectionStats(name) {
    const collection = db().collection(name);
    const viaAggregate = await safe(async () => {
        const [result] = await collection.aggregate([{ $collStats: { storageStats: {} } }]).toArray();
        return result?.storageStats || null;
    });
    const stats = viaAggregate || await safe(() => db().command({ collStats: name }), null);
    if (!stats) return null;
    return {
        name,
        count: stats.count || 0,
        dataSize: stats.size || 0,
        avgObjSize: stats.avgObjSize || 0,
        storageSize: stats.storageSize || 0,
        indexSize: stats.totalIndexSize || 0,
        reusableSize: stats.freeStorageSize || 0,
        nindexes: stats.nindexes || 0,
        indexSizes: stats.indexSizes || {},
        footprint: (stats.storageSize || 0) + (stats.totalIndexSize || 0),
    };
}

export async function getCollectionStats({ refresh = false } = {}) {
    return cached("collections", OVERVIEW_TTL_MS, async () => {
        const list = await db().listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray();
        const names = list
            .filter((item) => (item.type || "collection") === "collection" && !item.name.startsWith("system."))
            .map((item) => item.name);
        const linkedByName = new Map(
            Object.entries(LINKED_COLLECTIONS).map(([key, value]) => [value.model.collection.collectionName, key])
        );
        const stats = [];
        for (const name of names) {
            const entry = await collectionStats(name);
            if (!entry) continue;
            const linkedKey = linkedByName.get(name);
            stats.push({
                ...entry,
                label: linkedKey ? collectionLabel(linkedKey) : name,
                cleanupCategory: linkedKey ? LINKED_COLLECTIONS[linkedKey].category : null,
            });
        }
        return stats.sort((a, b) => b.footprint - a.footprint);
    }, { refresh });
}

/** Index usage counters (since the last MongoDB restart) for the biggest collections. */
export async function getIndexHealth({ top = 12, refresh = false } = {}) {
    return cached(`indexes:${top}`, OVERVIEW_TTL_MS, async () => {
        const collections = (await getCollectionStats({ refresh })).slice(0, top);
        const result = [];
        for (const item of collections) {
            const usage = await safe(() => db().collection(item.name).aggregate([{ $indexStats: {} }]).toArray(), []);
            const definitions = await safe(() => listIndexesSafe(db().collection(item.name)), []);
            const byName = new Map(definitions.map((index) => [index.name, index]));
            result.push({
                collection: item.name,
                label: item.label,
                indexes: usage
                    .map((entry) => ({
                        name: entry.name,
                        key: entry.key,
                        ops: Number(entry.accesses?.ops || 0),
                        since: entry.accesses?.since || null,
                        size: item.indexSizes?.[entry.name] || 0,
                        unique: Boolean(byName.get(entry.name)?.unique),
                        // Only shown as a hint; indexes are never dropped automatically.
                        unusedCandidate: entry.name !== "_id_" && !byName.get(entry.name)?.unique && !byName.get(entry.name)?.expireAfterSeconds && Number(entry.accesses?.ops || 0) === 0,
                    }))
                    .sort((a, b) => b.size - a.size),
            });
        }
        return result;
    }, { refresh });
}

export async function getOverview({ storageQuotaGB = null, refresh = false } = {}) {
    if (refresh) invalidateInsights();
    const [storage, server, collections, recommendedIndexes] = await Promise.all([
        getStorageSnapshot(),
        cached("server", OVERVIEW_TTL_MS, getServerInfo, { refresh }),
        getCollectionStats({ refresh }),
        getRecommendedIndexStatus(),
    ]);
    const quotaBytes = Number(storageQuotaGB) > 0 ? Math.round(Number(storageQuotaGB) * 1024 ** 3) : null;
    const limit = quotaBytes
        ? { source: "quota", bytes: quotaBytes, used: storage.totalSize, free: Math.max(0, quotaBytes - storage.totalSize) }
        : storage.fsTotalSize
            ? { source: "disk", bytes: storage.fsTotalSize, used: storage.fsUsedSize, free: Math.max(0, storage.fsTotalSize - (storage.fsUsedSize || 0)) }
            : { source: "unknown", bytes: null, used: storage.totalSize, free: null };
    const totalFootprint = collections.reduce((sum, item) => sum + item.footprint, 0);
    return {
        storage,
        limit,
        server,
        collections: collections.map((item) => ({
            ...item,
            share: totalFootprint ? item.footprint / totalFootprint : 0,
            indexSizes: undefined,
        })),
        recommendedIndexes,
        generatedAt: new Date(),
    };
}

/* ------------------------------------------------------------------ */
/* Per-tenant usage (approximate: documents x average document size)    */
/* ------------------------------------------------------------------ */

async function tenantIndexHint(collection) {
    const indexes = await listIndexesSafe(collection);
    const candidates = indexes
        .filter((index) => Object.keys(index.key || {})[0] === "tenantId" && !index.partialFilterExpression && !index.sparse)
        .sort((a, b) => Object.keys(a.key).length - Object.keys(b.key).length);
    return candidates[0]?.name || null;
}

async function countsByTenant(collection, { match = null, hint = null } = {}) {
    const pipeline = [];
    if (match) pipeline.push({ $match: match });
    pipeline.push({ $group: { _id: "$tenantId", count: { $sum: 1 } } });
    const rows = await collection.aggregate(pipeline, { allowDiskUse: true, ...(hint ? { hint } : {}) }).toArray();
    const counts = new Map();
    for (const row of rows) {
        const key = HEX24.test(idString(row._id)) ? idString(row._id).toLowerCase() : "__none__";
        counts.set(key, (counts.get(key) || 0) + row.count);
    }
    return counts;
}

export async function getTenantUsage({ generalCutoff = null, refresh = false } = {}) {
    return cached(`tenants:${generalCutoff ? new Date(generalCutoff).toISOString().slice(0, 10) : ""}`, TENANT_TTL_MS, async () => {
        const collectionStatsList = await getCollectionStats({ refresh });
        const statsByName = new Map(collectionStatsList.map((item) => [item.name, item]));
        const tenantMap = new Map();
        const ensure = (key) => {
            if (!tenantMap.has(key)) tenantMap.set(key, { tenantId: key === "__none__" ? null : key, name: "", code: "", collections: {}, docs: 0, bytes: 0, oldBookings: null });
            return tenantMap.get(key);
        };
        const skipped = [];

        for (const [key, entry] of Object.entries(LINKED_COLLECTIONS)) {
            if (["bookedtestsvalues", "lisdata", "notifications"].includes(key)) continue; // not stored per lab
            const collection = entry.model.collection;
            const stats = statsByName.get(collection.collectionName);
            if (!stats || !stats.count) continue;
            const hint = await tenantIndexHint(collection);
            if (!hint && stats.count > 200000) {
                skipped.push(collectionLabel(key));
                continue;
            }
            const counts = await safe(() => countsByTenant(collection, { hint }), null);
            if (!counts) {
                skipped.push(collectionLabel(key));
                continue;
            }
            for (const [tenantKey, count] of counts) {
                const row = ensure(tenantKey);
                const bytes = Math.round(count * (stats.avgObjSize || 0));
                row.collections[key] = { label: collectionLabel(key), count, bytes };
                row.docs += count;
                row.bytes += bytes;
            }
        }

        if (generalCutoff) {
            const bookings = LINKED_COLLECTIONS.testbookings.model.collection;
            const hint = await hasIndexNamedOrKey(bookings, { tenantId: 1, createdAt: 1, _id: 1 });
            if (hint) {
                const counts = await safe(() => countsByTenant(bookings, { match: { createdAt: { $lt: new Date(generalCutoff) } }, hint }), null);
                if (counts) for (const [tenantKey, count] of counts) ensure(tenantKey).oldBookings = count;
            }
        }

        const keys = [...tenantMap.keys()].filter((key) => key !== "__none__");
        const docs = keys.length
            ? await Tenant.collection
                .find({ _id: { $in: keys.map((key) => new mongoose.Types.ObjectId(key)) } }, { projection: { name: 1, code: 1 } })
                .toArray()
            : [];
        const names = new Map(docs.map((doc) => [idString(doc._id).toLowerCase(), doc]));
        for (const [key, row] of tenantMap) {
            if (key === "__none__") row.name = "(no lab / tenant)";
            else {
                row.name = names.get(key)?.name || "(lab record missing)";
                row.code = names.get(key)?.code || "";
            }
        }
        const rows = [...tenantMap.values()].sort((a, b) => b.bytes - a.bytes);
        return { tenants: rows, approximate: true, skipped, generatedAt: new Date() };
    }, { refresh });
}

/** Labs for the scope picker (every lab that has bookings, plus every lab record). */
export async function listTenantsForPicker() {
    const bookingTenantIds = await LINKED_COLLECTIONS.testbookings.model.collection.distinct("tenantId");
    const keys = new Set(bookingTenantIds.map((value) => idString(value).toLowerCase()).filter((key) => HEX24.test(key)));
    const docs = await Tenant.collection.find({}, { projection: { name: 1, code: 1 } }).toArray();
    docs.forEach((doc) => keys.add(idString(doc._id).toLowerCase()));
    const byId = new Map(docs.map((doc) => [idString(doc._id).toLowerCase(), doc]));
    return [...keys]
        .map((key) => ({
            tenantId: key,
            name: byId.get(key)?.name || "(lab record missing)",
            code: byId.get(key)?.code || "",
            hasBookings: bookingTenantIds.some((value) => idString(value).toLowerCase() === key),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/* ------------------------------------------------------------------ */
/* Optimize job                                                         */
/* ------------------------------------------------------------------ */

export const COMPACT_EXPLANATION =
    "Deleting documents does not shrink the database files: MongoDB keeps the freed space for re-use. " +
    "'compact' rewrites a collection and its indexes and returns that space to the disk. It needs MongoDB 4.4 or newer " +
    "(older versions block the whole database) and is heavy on disk, so run it at a quiet time. " +
    "'reIndex' is not used: it is deprecated, blocks the collection while it runs, and compact already rebuilds the index files.";

/**
 * options = { createIndexes: bool, compact: [collectionNames], clearPlanCache: bool }
 * hooks   = { onProgress({ phase, message, step, steps }), isCancelled() }
 */
export async function executeOptimize(options = {}, hooks = {}) {
    const report = {
        indexes: null,
        compact: [],
        planCache: [],
        warnings: [],
        errors: [],
        server: null,
    };
    const progress = async (phase, message, step, steps) => {
        if (typeof hooks.onProgress === "function") {
            await safe(() => hooks.onProgress({ phase, message, step, steps, updatedAt: new Date() }));
        }
    };
    const server = await getServerInfo();
    report.server = { version: server.version, replicaSet: server.replicaSet };
    const version = parseVersion(server.version);
    const compactList = Array.isArray(options.compact) ? [...new Set(options.compact.map(String))] : [];
    const steps = (options.createIndexes ? 1 : 0) + compactList.length + (options.clearPlanCache ? 1 : 0);
    let step = 0;
    let cancelled = false;
    const isCancelled = async () => {
        if (typeof hooks.isCancelled === "function" && (await safe(() => hooks.isCancelled(), false))) cancelled = true;
        return cancelled;
    };

    if (options.createIndexes) {
        step += 1;
        await progress("indexes", "Creating recommended indexes", step, steps);
        const result = await ensureRecommendedIndexes();
        report.indexes = { created: result.created, failed: result.failed };
        result.failed.forEach((item) => report.errors.push(`Index ${item.name} on ${item.collection}: ${item.error}`));
    }

    if (compactList.length) {
        if (!version.atLeast(4, 4)) {
            report.warnings.push(`Compact skipped: MongoDB ${server.version} would block the whole database while compacting. MongoDB 4.4+ is required.`);
            step += compactList.length;
        } else {
            const existing = new Set((await db().listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name));
            for (const name of compactList) {
                if (await isCancelled()) break;
                step += 1;
                if (!existing.has(name)) {
                    report.warnings.push(`Compact skipped for unknown collection "${name}".`);
                    continue;
                }
                await progress("compact", `Compacting ${name}`, step, steps);
                const before = await collectionStats(name);
                const startedAt = Date.now();
                let outcome = null;
                let error = null;
                try {
                    outcome = await db().command({ compact: name });
                } catch (firstError) {
                    const text = String(firstError?.message || "");
                    if (/primary|force/i.test(text)) {
                        try {
                            outcome = await db().command({ compact: name, force: true });
                        } catch (secondError) {
                            error = secondError;
                        }
                    } else {
                        error = firstError;
                    }
                }
                const after = await collectionStats(name);
                report.compact.push({
                    collection: name,
                    ok: !error,
                    error: error ? error.message : null,
                    ms: Date.now() - startedAt,
                    bytesFreed: outcome?.bytesFreed ?? null,
                    before: before ? { storageSize: before.storageSize, indexSize: before.indexSize, reusableSize: before.reusableSize } : null,
                    after: after ? { storageSize: after.storageSize, indexSize: after.indexSize, reusableSize: after.reusableSize } : null,
                });
                if (error) report.errors.push(`Compact ${name}: ${error.message}`);
            }
        }
    }

    if (options.clearPlanCache && !cancelled) {
        step += 1;
        await progress("planCache", "Clearing cached query plans", step, steps);
        const names = [...new Set(RECOMMENDED_INDEXES.map((spec) => spec.model.collection.collectionName)
            .concat(Object.values(LINKED_COLLECTIONS).map((entry) => entry.model.collection.collectionName)))];
        for (const name of names) {
            const ok = await safe(async () => {
                await db().command({ planCacheClear: name });
                return true;
            }, false);
            report.planCache.push({ collection: name, ok });
        }
    }

    invalidateInsights();
    return { ...report, cancelled };
}
