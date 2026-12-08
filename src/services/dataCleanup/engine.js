import mongoose from "mongoose";
import { newBooking } from "../../models/NewBooking.model.js";
import { reports } from "../../models/reportData.model.js";
import { bookedTestsresult } from "../../models/Testvalues.model.js";
import { customization } from "../../models/printsetting.model.js";
import { invoices } from "../../models/invoicepdf.model.js";
import { acceptedBarcode } from "../../models/samples.model.js";
import { Conversation } from "../../models/message.model.js";
import { NotificationDelivery } from "../../models/notificationDelivery.model.js";
import { Notification } from "../../models/notification.model.js";
import { lisdata } from "../../models/lismodel.js";
import { Tenant } from "../../models/tenant.model.js";
import { DataCleanupManifest } from "../../models/dataCleanup.model.js";
import { BookingClassifier, BOOKING_PROJECTION, tenantMatch, tenantVariants } from "./classifier.js";
import { idString } from "./catalogResolver.js";
import {
    ATTACHMENT_FORMAT,
    DATA_CATEGORY_KEYS,
    ORPHAN_SPECS,
    collectionLabel,
    expandCategories,
} from "./registry.js";
import {
    RETENTION_CLASSES,
    ageGuardFilter,
    bookingGuardFilter,
    escapeRegex,
    getAgeReference,
    isEligible,
    normalizePolicy,
    objectIdFromDate,
    objectIdToDate,
} from "./policy.js";
import { ensureRecommendedIndexes, hasIndexNamedOrKey } from "./indexes.js";

/*
 * Cleanup ENGINE: runs a preview (dry run, nothing is changed) or a real cleanup.
 *
 * Safety design:
 *  - Tenants (labs) are processed one by one; every query is scoped to the tenant.
 *  - Each booking is classified by the policy (classifier.js). Only bookings the
 *    policy marks eligible are touched.
 *  - Before ANY related record is deleted, the booking is re-checked in the
 *    database with a guard filter (tenant + every timestamp older than the cutoff).
 *    The booking delete itself uses the same guard filter.
 *  - Related records are deleted first and the booking last, so an interruption
 *    can never leave a booking without its data being found again.
 *  - Attachment files are deleted from Cloudinary BEFORE their records; if a file
 *    cannot be deleted the whole booking is skipped and retried next run.
 *  - After every batch the result is verified; a critical anomaly stops the run.
 */

const HEX24 = /^[a-f0-9]{24}$/i;
const SAMPLE_LIMIT = 25;
const PROGRESS_INTERVAL_MS = 2000;
const TENANT_PERSIST_INTERVAL_MS = 10000;
const ORPHAN_KEY_PAGE = 2000;
const ORPHAN_DOC_CHUNK = 500;
const REGEX_CHUNK = 100;
const QUERY_CHUNK = 1000;
const CLOUDINARY_CONCURRENCY = 4;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const uniq = (values) => [...new Set(values)];
const chunks = (list, size) => {
    const out = [];
    for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
    return out;
};

export const COLLECTION_MAP = Object.freeze({
    testbookings: newBooking,
    reports,
    bookedtestsvalues: bookedTestsresult,
    customizations: customization,
    invoices,
    acceptedbarcodes: acceptedBarcode,
    conversations: Conversation,
    notificationdeliveries: NotificationDelivery,
    notifications: Notification,
    lisdata,
});

const coll = (key) => COLLECTION_MAP[key].collection;

/* ------------------------------------------------------------------ */
/* Cloudinary (lazy: the util throws at import time when env is missing) */
/* ------------------------------------------------------------------ */

let cloudinaryClientPromise = null;

async function getCloudinaryClient() {
    if (!cloudinaryClientPromise) {
        cloudinaryClientPromise = (async () => {
            await import("../../utils/cloudinary.js"); // configures the SDK
            const { v2 } = await import("cloudinary");
            return v2;
        })().catch((error) => {
            cloudinaryClientPromise = null;
            throw error;
        });
    }
    return cloudinaryClientPromise;
}

let fileDeleterOverride = null;

/** Test seam: replaces the Cloudinary file deleter (pass null to restore). */
export function setFileDeleterForTests(fn) {
    fileDeleterOverride = typeof fn === "function" ? fn : null;
}

/** Returns Cloudinary's raw result: "ok", "not found", ... (throws on network / config errors). */
export async function defaultDeleteFile(publicId, resourceType) {
    const client = await getCloudinaryClient();
    const response = await client.uploader.destroy(publicId, { resource_type: resourceType, invalidate: true });
    return response?.result;
}

/* ------------------------------------------------------------------ */
/* Measuring                                                            */
/* ------------------------------------------------------------------ */

const emptyCounter = () => ({ count: 0, bytes: 0 });
const addCounter = (target, key, value) => {
    if (!target[key]) target[key] = emptyCounter();
    target[key].count += value.count || 0;
    target[key].bytes += value.bytes || 0;
};

async function averageObjectSize(ctx, collection) {
    const name = collection.collectionName;
    if (ctx.avgSizeCache.has(name)) return ctx.avgSizeCache.get(name);
    let avg = 0;
    try {
        const [stats] = await collection.aggregate([{ $collStats: { storageStats: {} } }]).toArray();
        avg = stats?.storageStats?.avgObjSize || 0;
    } catch {
        try {
            const stats = await mongoose.connection.db.command({ collStats: name });
            avg = stats?.avgObjSize || 0;
        } catch {
            avg = 0;
        }
    }
    ctx.avgSizeCache.set(name, avg);
    return avg;
}

/** Counts matching documents and their exact BSON size ($bsonSize needs MongoDB 4.4+). */
async function measure(ctx, collection, filter) {
    if (ctx.bsonSizeSupported !== false) {
        try {
            const [result] = await collection
                .aggregate(
                    [
                        { $match: filter },
                        { $group: { _id: null, count: { $sum: 1 }, bytes: { $sum: { $bsonSize: "$$ROOT" } } } },
                    ],
                    { allowDiskUse: true }
                )
                .toArray();
            ctx.bsonSizeSupported = true;
            return { count: result?.count || 0, bytes: result?.bytes || 0, exact: true };
        } catch (error) {
            if (ctx.bsonSizeSupported === true) throw error;
            ctx.bsonSizeSupported = false;
            ctx.warnOnce("bsonsize", "This MongoDB version cannot measure exact document sizes; sizes are estimated from the collection average.");
        }
    }
    const count = await collection.countDocuments(filter);
    const avg = await averageObjectSize(ctx, collection);
    return { count, bytes: Math.round(count * avg), exact: false };
}

/** Measures, then (unless dry run) deletes. Returns what was (or would be) deleted. */
async function removeDocs(ctx, key, filter) {
    const collection = coll(key);
    const measured = await measure(ctx, collection, filter);
    if (!measured.count) return emptyCounter();
    if (ctx.dryRun) return { count: measured.count, bytes: measured.bytes };
    const result = await collection.deleteMany(filter);
    const deleted = result?.deletedCount || 0;
    const bytes = measured.count ? Math.round((measured.bytes * Math.min(deleted, measured.count)) / measured.count) : 0;
    return { count: deleted, bytes };
}

/* ------------------------------------------------------------------ */
/* Context                                                              */
/* ------------------------------------------------------------------ */

function newTenantStats(tenant) {
    return {
        tenantId: tenant ? tenant.key : null,
        name: tenant ? tenant.name : "(no lab / tenant)",
        code: tenant ? tenant.code : "",
        totalBookings: 0,
        examined: 0,
        eligible: 0,
        processed: 0,
        guardBlocked: 0,
        cloudinaryBlocked: 0,
        capped: false,
        kept: { documented: 0, uncertain: 0, notOldEnough: 0 },
        byClass: {},
        collections: {},
        orphans: {},
        docs: 0,
        bytes: 0,
        nextEligibleAt: null,
        samples: { deleted: [], kept: [] },
    };
}

class RunContext {
    constructor(options, hooks) {
        this.dryRun = Boolean(options.dryRun);
        this.trigger = options.trigger || "manual";
        this.runId = options.runId || null;
        this.policy = normalizePolicy(options.policy);
        this.cutoffs = options.cutoffs;
        this.categories = expandCategories(options.categories);
        const orphanCategories = DATA_CATEGORY_KEYS.filter((key) => this.categories.has(key));
        this.orphanCategories = new Set(orphanCategories.length ? orphanCategories : DATA_CATEGORY_KEYS);
        this.bookingMode = [...this.categories].some((key) => key !== "orphans");
        this.tenantIds = Array.isArray(options.tenantIds) ? uniq(options.tenantIds.map(idString).filter((id) => HEX24.test(id))) : [];
        this.allTenants = this.tenantIds.length === 0;
        this.limits = options.limits || {};
        this.batchSize = Math.min(1000, Math.max(25, Number(options.batchSize) || 250));
        this.pauseMs = Math.min(5000, Math.max(0, Number(options.pauseBetweenBatchesMs) || 0));
        this.deleteCloudinaryFiles = options.deleteCloudinaryFiles !== false;
        this.deleteFile = hooks.deleteFile || fileDeleterOverride || defaultDeleteFile;
        this.hooks = hooks;

        this.classifier = new BookingClassifier({ policy: this.policy, cutoffs: this.cutoffs });
        this.avgSizeCache = new Map();
        this.bsonSizeSupported = undefined;

        this.tenantStats = new Map();
        this.collections = {};
        this.orphans = {};
        this.orphansKept = {}; // leftovers found but still inside their retention period
        this.cloudinary = { files: 0, deleted: 0, alreadyMissing: 0, failed: 0, shared: 0, keptSettingOff: 0, wouldDelete: 0 };
        this.verification = { batches: 0, checks: 0, passed: true, leftovers: {}, notes: [] };
        this.bookings = {
            examined: 0,
            eligible: 0,
            processed: 0,
            guardBlocked: 0,
            cloudinaryBlocked: 0,
            kept: { documented: 0, uncertain: 0, notOldEnough: 0 },
            byClass: {},
            capped: false,
        };
        this.lis = { sharedBarcodesKept: 0 };
        this.warnings = [];
        this.warningKeys = new Set();
        this.errors = [];
        this.info = [];
        this.critical = null;
        this.cancelled = false;
        this.progress = {
            phase: "starting",
            message: "",
            tenantIndex: 0,
            tenantCount: 0,
            currentTenant: "",
        };
        this.lastPersistAt = 0;
        this.lastTenantPersistAt = 0;
        this.lastCancelCheckAt = 0;
    }

    warn(message) {
        if (this.warnings.length < 200) this.warnings.push(message);
    }

    warnOnce(key, message) {
        if (this.warningKeys.has(key)) return;
        this.warningKeys.add(key);
        this.warn(message);
    }

    error(scope, error) {
        if (this.errors.length < 200) {
            this.errors.push({ scope, message: error?.message || String(error), at: new Date() });
        }
    }

    flagCritical(message) {
        if (!this.critical) this.critical = message;
        this.verification.passed = false;
        this.verification.notes.push(`CRITICAL: ${message}`);
    }

    statsFor(tenant) {
        const key = tenant ? tenant.key : "__none__";
        if (!this.tenantStats.has(key)) this.tenantStats.set(key, newTenantStats(tenant));
        return this.tenantStats.get(key);
    }

    addBookingData(stats, key, value) {
        addCounter(this.collections, key, value);
        addCounter(stats.collections, key, value);
        stats.docs += value.count;
        stats.bytes += value.bytes;
    }

    addOrphanData(stats, key, value) {
        addCounter(this.orphans, key, value);
        addCounter(stats.orphans, key, value);
        stats.docs += value.count;
        stats.bytes += value.bytes;
    }

    remainingBookingCap(stats) {
        let remaining = Number.POSITIVE_INFINITY;
        if (Number.isFinite(this.limits.maxBookings)) {
            remaining = Math.min(remaining, this.limits.maxBookings - this.bookings.processed);
        }
        if (this.limits.perTenant && typeof this.limits.perTenant === "object") {
            const allowed = Number(this.limits.perTenant[stats.tenantId] ?? 0);
            remaining = Math.min(remaining, allowed - stats.processed);
        }
        return Math.max(0, remaining);
    }

    remainingOrphanCap(key) {
        if (!this.limits.orphans || typeof this.limits.orphans !== "object") return Number.POSITIVE_INFINITY;
        const allowed = Number(this.limits.orphans[key] ?? 0);
        return Math.max(0, allowed - (this.orphans[key]?.count || 0));
    }

    async shouldStop() {
        if (this.critical || this.cancelled) return true;
        const now = Date.now();
        if (now - this.lastCancelCheckAt >= 1000 && typeof this.hooks.isCancelled === "function") {
            this.lastCancelCheckAt = now;
            try {
                if (await this.hooks.isCancelled()) this.cancelled = true;
            } catch {
                // a failed cancel check must not stop the run
            }
        }
        return this.cancelled;
    }

    setPhase(phase, message = "") {
        this.progress.phase = phase;
        this.progress.message = message;
    }

    snapshot({ includeTenants = false } = {}) {
        const totals = this.totals();
        const data = {
            progress: {
                ...this.progress,
                bookingsExamined: this.bookings.examined,
                bookingsEligible: this.bookings.eligible,
                bookingsProcessed: this.bookings.processed,
                docs: totals.docs,
                bytes: totals.bytes,
                updatedAt: new Date(),
            },
            summary: this.summary(),
        };
        if (includeTenants) data.tenants = this.tenantList();
        return data;
    }

    async persist(force = false) {
        const now = Date.now();
        if (!force && now - this.lastPersistAt < PROGRESS_INTERVAL_MS) return;
        this.lastPersistAt = now;
        const includeTenants = force || now - this.lastTenantPersistAt >= TENANT_PERSIST_INTERVAL_MS;
        if (includeTenants) this.lastTenantPersistAt = now;
        if (typeof this.hooks.onProgress === "function") {
            try {
                await this.hooks.onProgress(this.snapshot({ includeTenants }));
            } catch (error) {
                this.error("progress", error);
            }
        }
    }

    totals() {
        const sum = (map) => Object.values(map).reduce(
            (acc, value) => ({ docs: acc.docs + value.count, bytes: acc.bytes + value.bytes }),
            { docs: 0, bytes: 0 }
        );
        const linked = sum(this.collections);
        const orphans = sum(this.orphans);
        return { docs: linked.docs + orphans.docs, bytes: linked.bytes + orphans.bytes, linked, orphans };
    }

    tenantList() {
        return [...this.tenantStats.values()].sort((a, b) => b.bytes - a.bytes || b.processed - a.processed);
    }

    summary() {
        const labelled = (map) => Object.fromEntries(
            Object.entries(map)
                .sort((a, b) => b[1].bytes - a[1].bytes)
                .map(([key, value]) => [key, { label: collectionLabel(key), ...value }])
        );
        const totals = this.totals();
        return {
            dryRun: this.dryRun,
            categories: [...this.categories],
            bookings: this.bookings,
            collections: labelled(this.collections),
            orphans: labelled(this.orphans),
            orphansKept: labelled(this.orphansKept),
            totals,
            cloudinary: this.cloudinary,
            lis: this.lis,
            exactSizes: this.bsonSizeSupported !== false,
            topTenants: this.tenantList()
                .filter((stats) => stats.docs > 0)
                .slice(0, 10)
                .map((stats) => ({ tenantId: stats.tenantId, name: stats.name, docs: stats.docs, bytes: stats.bytes, bookings: stats.processed })),
        };
    }
}

/* ------------------------------------------------------------------ */
/* Tenants                                                              */
/* ------------------------------------------------------------------ */

async function describeTenants(keys) {
    const valid = keys.filter((key) => HEX24.test(key));
    const docs = valid.length
        ? await Tenant.collection
            .find({ _id: { $in: valid.map((key) => new mongoose.Types.ObjectId(key)) } }, { projection: { name: 1, code: 1 } })
            .toArray()
        : [];
    const byId = new Map(docs.map((doc) => [idString(doc._id), doc]));
    return valid.map((key) => ({
        key,
        oid: new mongoose.Types.ObjectId(key),
        variants: tenantVariants(key),
        name: byId.get(key)?.name || "(lab record missing)",
        code: byId.get(key)?.code || "",
    }));
}

/** Distinct tenant ids of a collection, normalised to hex (uses the tenantId index). */
async function distinctTenantKeys(collection) {
    const values = await collection.distinct("tenantId");
    const keys = new Set();
    let hasNone = false;
    for (const value of values) {
        if (value === null || value === undefined || value === "") {
            hasNone = true;
            continue;
        }
        const key = idString(value);
        if (HEX24.test(key)) keys.add(key.toLowerCase());
    }
    return { keys: [...keys], hasNone };
}

async function resolveTenants(ctx) {
    if (!ctx.allTenants) return describeTenants(ctx.tenantIds.map((id) => id.toLowerCase()));
    const { keys, hasNone } = await distinctTenantKeys(coll("testbookings"));
    if (hasNone) {
        const count = await coll("testbookings").countDocuments({ tenantId: null });
        if (count) ctx.warn(`${count} booking(s) have no lab (tenantId). They are never deleted automatically.`);
    }
    return describeTenants(keys);
}

/* ------------------------------------------------------------------ */
/* Bookings pass                                                        */
/* ------------------------------------------------------------------ */

async function fetchBookingBatch(ctx, tenant, pass, state) {
    const tenantIn = { $in: tenant.variants };
    let filter;
    let sort;
    if (pass === "dated") {
        filter = { tenantId: tenantIn, createdAt: { $lt: ctx.cutoffs.generalCutoff } };
        if (state) {
            filter.$or = [
                { createdAt: { $gt: state.createdAt } },
                { createdAt: state.createdAt, _id: { $gt: state._id } },
            ];
        }
        sort = { createdAt: 1, _id: 1 };
    } else {
        // Legacy records without createdAt: their age comes from booking date / ObjectId time.
        filter = {
            tenantId: tenantIn,
            createdAt: null,
            _id: { $lt: objectIdFromDate(ctx.cutoffs.generalCutoff), ...(state ? { $gt: state._id } : {}) },
        };
        sort = { _id: 1 };
    }
    let cursor = coll("testbookings").find(filter, { projection: BOOKING_PROJECTION }).sort(sort).limit(ctx.batchSize);
    if (ctx.scanIndex) cursor = cursor.hint(ctx.scanIndex);
    return cursor.toArray();
}

function recordDecision(ctx, stats, decision) {
    ctx.bookings.examined += 1;
    stats.examined += 1;
    for (const target of [ctx.bookings.byClass, stats.byClass]) {
        if (!target[decision.cls]) target[decision.cls] = { examined: 0, eligible: 0 };
        target[decision.cls].examined += 1;
        if (decision.eligible) target[decision.cls].eligible += 1;
    }
    if (decision.eligible) {
        ctx.bookings.eligible += 1;
        stats.eligible += 1;
        return;
    }
    const keptKey = decision.retention === "documented"
        ? (decision.cls === "uncertain" ? "uncertain" : "documented")
        : "notOldEnough";
    ctx.bookings.kept[keptKey] += 1;
    stats.kept[keptKey] += 1;
    if (decision.eligibleFrom && (!stats.nextEligibleAt || decision.eligibleFrom < stats.nextEligibleAt)) {
        stats.nextEligibleAt = decision.eligibleFrom;
    }
    if (stats.samples.kept.length < SAMPLE_LIMIT) {
        stats.samples.kept.push({
            bookingId: decision.bookingId,
            patientName: decision.patientName,
            createdAt: decision.createdAt,
            status: decision.status,
            cls: decision.cls,
            classLabel: RETENTION_CLASSES[decision.cls]?.label || decision.cls,
            reason: decision.reason,
            documentedTests: decision.documentedTests,
            eligibleFrom: decision.eligibleFrom,
        });
    }
}

/** DB re-check: tenant + every timestamp older than the cutoff of the booking's retention class. */
async function guardCheck(ctx, tenant, decisions) {
    const allowed = [];
    const groups = new Map();
    for (const decision of decisions) {
        const cutoff = decision.retention === "documented" ? ctx.cutoffs.documentedCutoff : ctx.cutoffs.generalCutoff;
        const key = new Date(cutoff).getTime();
        if (!groups.has(key)) groups.set(key, { cutoff, items: [] });
        groups.get(key).items.push(decision);
    }
    for (const { cutoff, items } of groups.values()) {
        const ids = items.map((item) => item.bookingObjectId);
        const found = await coll("testbookings")
            .find(bookingGuardFilter({ $in: tenant.variants }, ids, cutoff), { projection: { _id: 1 } })
            .toArray();
        const ok = new Set(found.map((doc) => idString(doc._id)));
        for (const item of items) {
            if (ok.has(idString(item.bookingObjectId))) allowed.push({ ...item, guardCutoff: cutoff });
        }
    }
    return allowed;
}

/* ------------------------------------------------------------------ */
/* Attachments / Cloudinary                                             */
/* ------------------------------------------------------------------ */

const attachmentResourceType = (attachment) =>
    attachment?.resourceType || (attachment?.fileType === "pdf" ? "raw" : "image");

async function destroyWithFallback(ctx, publicId, preferredType) {
    const types = uniq([preferredType, "image", "raw", "video"].filter(Boolean));
    for (const type of types) {
        try {
            const result = await ctx.deleteFile(publicId, type);
            if (result === "ok") return "deleted";
            if (result === "not found") continue;
            ctx.error("cloudinary", new Error(`Unexpected Cloudinary result "${result}" for ${publicId}`));
            return "failed";
        } catch (error) {
            ctx.error("cloudinary", error);
            ctx.warnOnce("cloudinary-failed", "Some attachment files could not be deleted from Cloudinary. Those bookings were skipped and will be retried on the next run.");
            return "failed";
        }
    }
    return "missing";
}

/**
 * Handles the files of customization records that are about to be deleted.
 * Returns the record ids that must be KEPT (file deletion failed) and, per
 * record, the files left on Cloudinary (setting off) for the audit manifest.
 */
async function handleAttachmentFiles(ctx, docs) {
    const failedDocIds = new Set();
    const keptFilesByDoc = new Map();
    const entries = [];
    for (const doc of docs) {
        for (const attachment of Array.isArray(doc.attachments) ? doc.attachments : []) {
            const publicId = String(attachment?.publicId || "").trim();
            if (publicId) entries.push({ docId: idString(doc._id), publicId, type: attachmentResourceType(attachment) });
        }
    }
    const publicIds = uniq(entries.map((entry) => entry.publicId));
    if (!publicIds.length) return { failedDocIds, keptFilesByDoc };
    ctx.cloudinary.files += publicIds.length;

    // A file referenced by any record that is NOT being deleted (or by a lab logo) stays on Cloudinary.
    const shared = new Set();
    const docIds = docs.map((doc) => doc._id);
    for (const chunk of chunks(publicIds, 500)) {
        const others = await coll("customizations")
            .find({ "attachments.publicId": { $in: chunk }, _id: { $nin: docIds } }, { projection: { "attachments.publicId": 1 } })
            .toArray();
        const chunkSet = new Set(chunk);
        others.forEach((doc) => (doc.attachments || []).forEach((attachment) => {
            if (chunkSet.has(attachment?.publicId)) shared.add(attachment.publicId);
        }));
        const logos = await Tenant.collection
            .find({ $or: [{ logopublicid: { $in: chunk } }, { nabllogopublicid: { $in: chunk } }] }, { projection: { logopublicid: 1, nabllogopublicid: 1 } })
            .toArray();
        logos.forEach((doc) => [doc.logopublicid, doc.nabllogopublicid].forEach((id) => chunkSet.has(id) && shared.add(id)));
    }
    ctx.cloudinary.shared += shared.size;
    const toDelete = publicIds.filter((id) => !shared.has(id));

    if (ctx.dryRun) {
        ctx.cloudinary.wouldDelete += toDelete.length;
        return { failedDocIds, keptFilesByDoc };
    }

    if (!ctx.deleteCloudinaryFiles) {
        ctx.cloudinary.keptSettingOff += toDelete.length;
        const keep = new Set(toDelete);
        entries.filter((entry) => keep.has(entry.publicId)).forEach((entry) => {
            if (!keptFilesByDoc.has(entry.docId)) keptFilesByDoc.set(entry.docId, []);
            keptFilesByDoc.get(entry.docId).push(entry.publicId);
        });
        return { failedDocIds, keptFilesByDoc };
    }

    const typeById = new Map(entries.map((entry) => [entry.publicId, entry.type]));
    const failed = new Set();
    for (const group of chunks(toDelete, CLOUDINARY_CONCURRENCY)) {
        const outcomes = await Promise.all(group.map((publicId) => destroyWithFallback(ctx, publicId, typeById.get(publicId))));
        outcomes.forEach((outcome, index) => {
            if (outcome === "deleted") ctx.cloudinary.deleted += 1;
            else if (outcome === "missing") ctx.cloudinary.alreadyMissing += 1;
            else {
                ctx.cloudinary.failed += 1;
                failed.add(group[index]);
            }
        });
    }
    entries.filter((entry) => failed.has(entry.publicId)).forEach((entry) => failedDocIds.add(entry.docId));
    return { failedDocIds, keptFilesByDoc };
}

const reportIdValues = (decisions) => decisions.flatMap((decision) => (decision.reportIds || []).flatMap((id) => [id, idString(id)]));

function customizationFilter(tenant, keys, reportIds) {
    return {
        tenantId: tenantMatch(tenant.oid),
        $or: [{ bookingId: { $in: keys } }, ...(reportIds.length ? [{ reportId: { $in: reportIds } }] : [])],
    };
}

async function processBookingAttachments(ctx, tenant, items) {
    const keys = items.map((item) => item.bookingId);
    const reportToBooking = new Map();
    items.forEach((item) => (item.reportIds || []).forEach((id) => reportToBooking.set(idString(id), item.bookingId)));
    const docs = await coll("customizations")
        .find(
            { ...customizationFilter(tenant, keys, reportIdValues(items)), "attachments.publicId": { $exists: true } },
            { projection: { _id: 1, bookingId: 1, reportId: 1, "attachments.publicId": 1, "attachments.resourceType": 1, "attachments.fileType": 1 } }
        )
        .toArray();
    const failedBookingKeys = new Set();
    const keptFilesByBooking = new Map();
    if (!docs.length) return { failedBookingKeys, keptFilesByBooking };

    const outcome = await handleAttachmentFiles(ctx, docs);
    const bookingOf = (doc) => idString(doc.bookingId) || reportToBooking.get(idString(doc.reportId)) || "";
    for (const doc of docs) {
        const docId = idString(doc._id);
        const bookingKey = bookingOf(doc);
        if (outcome.failedDocIds.has(docId)) failedBookingKeys.add(bookingKey);
        const kept = outcome.keptFilesByDoc.get(docId);
        if (kept?.length) keptFilesByBooking.set(bookingKey, [...(keptFilesByBooking.get(bookingKey) || []), ...kept]);
    }
    return { failedBookingKeys, keptFilesByBooking };
}

/* ------------------------------------------------------------------ */
/* LIS                                                                  */
/* ------------------------------------------------------------------ */

function sampleIdVariants(barcodes) {
    const values = [];
    for (const barcode of barcodes) {
        values.push(barcode);
        if (/^\d{1,15}$/.test(barcode)) values.push(Number(barcode));
    }
    return uniq(values);
}

/** Barcodes still used by bookings / accepted samples OTHER than the given ones. */
async function barcodesInUse(barcodes, { excludeBookingOids = [], excludeBookingKeys = [] } = {}) {
    const wanted = new Set(barcodes);
    const used = new Set();
    for (const chunk of chunks(barcodes, QUERY_CHUNK)) {
        const bookingDocs = await coll("testbookings")
            .find(
                { "tableData.barcodeId": { $in: chunk }, ...(excludeBookingOids.length ? { _id: { $nin: excludeBookingOids } } : {}) },
                { projection: { _id: 0, "tableData.barcodeId": 1 } }
            )
            .toArray();
        bookingDocs.forEach((doc) => (doc.tableData || []).forEach((row) => {
            const code = String(row?.barcodeId ?? "").trim();
            if (wanted.has(code)) used.add(code);
        }));
        const acceptedDocs = await coll("acceptedbarcodes")
            .find(
                { "barcodes.barcode": { $in: chunk }, ...(excludeBookingKeys.length ? { bookingId: { $nin: excludeBookingKeys } } : {}) },
                { projection: { _id: 0, "barcodes.barcode": 1 } }
            )
            .toArray();
        acceptedDocs.forEach((doc) => (doc.barcodes || []).forEach((entry) => {
            const code = String(entry?.barcode ?? "").trim();
            if (wanted.has(code)) used.add(code);
        }));
    }
    return used;
}

async function removeLisForBookings(ctx, items) {
    if (!ctx.barcodeIndex) {
        ctx.warnOnce("lis-index", "LIS machine data was skipped because the barcode index could not be created. Run 'Optimize' and try again.");
        return emptyCounter();
    }
    const barcodes = uniq(items.flatMap((item) => item.barcodes || []));
    if (!barcodes.length) return emptyCounter();
    const used = await barcodesInUse(barcodes, {
        excludeBookingOids: items.map((item) => item.bookingObjectId),
        excludeBookingKeys: items.map((item) => item.bookingId),
    });
    ctx.lis.sharedBarcodesKept += used.size;
    const free = barcodes.filter((code) => !used.has(code));
    if (!free.length) return emptyCounter();
    const guard = ageGuardFilter(["createdAt", "updatedAt"], ctx.cutoffs.generalCutoff);
    return removeDocs(ctx, "lisdata", { "lisData.sample_id": { $in: sampleIdVariants(free) }, ...guard });
}

/* ------------------------------------------------------------------ */
/* Batch processing                                                     */
/* ------------------------------------------------------------------ */

function linkedFilters(ctx, tenant, items) {
    const keys = items.map((item) => item.bookingId);
    const oids = items.map((item) => item.bookingObjectId);
    const reportIds = reportIdValues(items);
    const tMatch = tenantMatch(tenant.oid);
    const variants = tenant.variants;
    const filters = [];
    if (ctx.categories.has("results")) {
        filters.push(["reports", { tenantId: tMatch, bookingId: { $in: keys } }]);
        filters.push(["bookedtestsvalues", { BookingId: { $in: oids } }]);
    }
    if (ctx.categories.has("pdf")) {
        filters.push(["customizations", customizationFilter(tenant, keys, reportIds)]);
        filters.push(["invoices", { tenantId: tMatch, bookingId: { $in: keys } }]);
    }
    if (ctx.categories.has("samples")) {
        filters.push(["acceptedbarcodes", { tenantId: tMatch, bookingId: { $in: keys } }]);
    }
    if (ctx.categories.has("communication")) {
        filters.push(["conversations", { tenantId: tMatch, bookingId: { $in: keys } }]);
        filters.push(["notificationdeliveries", { tenantId: tMatch, bookingId: { $in: keys } }]);
        filters.push(["notifications", {
            "relatedData.bookingId": { $in: keys },
            $or: [
                { tenantId: { $in: variants } },
                { "relatedData.tenantId": { $in: variants } },
                { "recipients.tenantId": { $in: variants } },
                { tenantId: null, "relatedData.tenantId": null },
            ],
        }]);
    }
    return filters;
}

async function processEligibleBatch(ctx, tenant, stats, eligible, batchDecisions) {
    if (!eligible.length) return;

    // 1. Database guard BEFORE anything is touched.
    let items = await guardCheck(ctx, tenant, eligible);
    const blocked = eligible.length - items.length;
    if (blocked) {
        ctx.bookings.guardBlocked += blocked;
        stats.guardBlocked += blocked;
        ctx.warnOnce(`guard-${tenant.key}`, `${tenant.name}: some bookings changed during the run (or have a newer date) and were skipped by the safety check.`);
    }
    if (!items.length) return;

    // 2. Attachment files first (a failure keeps the whole booking for the next run).
    let keptFilesByBooking = new Map();
    if (ctx.categories.has("pdf")) {
        const attachments = await processBookingAttachments(ctx, tenant, items);
        keptFilesByBooking = attachments.keptFilesByBooking;
        if (attachments.failedBookingKeys.size) {
            const before = items.length;
            items = items.filter((item) => !attachments.failedBookingKeys.has(item.bookingId));
            ctx.bookings.cloudinaryBlocked += before - items.length;
            stats.cloudinaryBlocked += before - items.length;
        }
    }
    if (!items.length) return;

    // 3. Related data (children first).
    const filters = linkedFilters(ctx, tenant, items);
    for (const [key, filter] of filters) {
        ctx.addBookingData(stats, key, await removeDocs(ctx, key, filter));
    }
    if (ctx.categories.has("lis")) {
        ctx.addBookingData(stats, "lisdata", await removeLisForBookings(ctx, items));
    }

    // 4. The booking itself, with the guard filter inside the delete.
    let deletedBookingIds = null;
    if (ctx.categories.has("bookings")) {
        const groups = new Map();
        items.forEach((item) => {
            const key = new Date(item.guardCutoff).getTime();
            if (!groups.has(key)) groups.set(key, { cutoff: item.guardCutoff, ids: [] });
            groups.get(key).ids.push(item.bookingObjectId);
        });
        let removed = emptyCounter();
        for (const { cutoff, ids } of groups.values()) {
            const result = await removeDocs(ctx, "testbookings", bookingGuardFilter({ $in: tenant.variants }, ids, cutoff));
            removed = { count: removed.count + result.count, bytes: removed.bytes + result.bytes };
        }
        ctx.addBookingData(stats, "testbookings", removed);
        if (!ctx.dryRun) {
            ctx.verification.checks += 1;
            if (removed.count > items.length) {
                ctx.flagCritical(`${tenant.name}: deleted ${removed.count} bookings but only ${items.length} were approved.`);
            }
            const remaining = await coll("testbookings")
                .find({ _id: { $in: items.map((item) => item.bookingObjectId) } }, { projection: { _id: 1 } })
                .toArray();
            const remainingSet = new Set(remaining.map((doc) => idString(doc._id)));
            deletedBookingIds = new Set(items.map((item) => idString(item.bookingObjectId)).filter((id) => !remainingSet.has(id)));
        }
    }

    ctx.bookings.processed += items.length;
    stats.processed += items.length;
    for (const item of items) {
        if (stats.samples.deleted.length >= SAMPLE_LIMIT) break;
        stats.samples.deleted.push({
            bookingId: item.bookingId,
            patientName: item.patientName,
            createdAt: item.createdAt,
            status: item.status,
            cls: item.cls,
            classLabel: RETENTION_CLASSES[item.cls]?.label || item.cls,
            reason: item.reason,
            documentedTests: [...item.documentedTests, ...item.exceptionTests],
        });
    }

    if (ctx.dryRun) return;

    // 5. Verification of this batch.
    ctx.verification.batches += 1;
    const processedIds = new Set(items.map((item) => idString(item.bookingObjectId)));
    const keptIds = batchDecisions
        .filter((decision) => !processedIds.has(idString(decision.bookingObjectId)))
        .map((decision) => decision.bookingObjectId);
    if (keptIds.length && ctx.categories.has("bookings")) {
        ctx.verification.checks += 1;
        const stillThere = await coll("testbookings").countDocuments({ _id: { $in: keptIds } });
        if (stillThere < keptIds.length) {
            ctx.flagCritical(`${tenant.name}: ${keptIds.length - stillThere} booking(s) that had to be KEPT are missing after the batch. The run was stopped; please check manually.`);
        }
    }
    for (const [key, filter] of filters) {
        ctx.verification.checks += 1;
        const left = await coll(key).countDocuments(filter);
        if (left) {
            addCounter(ctx.verification.leftovers, key, { count: left, bytes: 0 });
            ctx.warnOnce(`leftover-${key}`, `${collectionLabel(key)}: some records were added while the cleanup was running and were not deleted. The leftover sweep will pick them up later.`);
        }
    }

    // 6. Audit manifest (one record per booking: what was deleted and why).
    const manifest = items
        .filter((item) => !deletedBookingIds || deletedBookingIds.has(idString(item.bookingObjectId)))
        .map((item) => ({
            runId: ctx.runId,
            trigger: ctx.trigger,
            tenantId: tenant.oid,
            bookingObjectId: item.bookingObjectId,
            bookingId: item.bookingId,
            status: item.status,
            bookingCreatedAt: item.createdAt instanceof Date ? item.createdAt : null,
            ageReference: item.ageReference,
            retentionClass: item.cls,
            reason: item.reason,
            documentedTests: [...item.documentedTests, ...item.exceptionTests],
            categories: [...ctx.categories].filter((key) => key !== "orphans"),
            cloudinaryPublicIds: keptFilesByBooking.get(item.bookingId) || [],
            deletedAt: new Date(),
        }));
    if (manifest.length) {
        try {
            await DataCleanupManifest.collection.insertMany(manifest, { ordered: false });
        } catch (error) {
            ctx.error("manifest", error);
        }
    }
}

async function processTenantBookings(ctx, tenant, index, total) {
    const stats = ctx.statsFor(tenant);
    ctx.progress.tenantIndex = index + 1;
    ctx.progress.tenantCount = total;
    ctx.progress.currentTenant = tenant.name;
    ctx.setPhase("bookings", `Checking bookings of ${tenant.name}`);
    await ctx.classifier.prepareTenant(tenant.oid);
    stats.totalBookings = await coll("testbookings").countDocuments({ tenantId: { $in: tenant.variants } });

    for (const pass of ["dated", "legacy"]) {
        let state = null;
        while (true) {
            if (await ctx.shouldStop()) return;
            if (ctx.remainingBookingCap(stats) <= 0) {
                stats.capped = true;
                ctx.bookings.capped = true;
                return;
            }
            const batch = await fetchBookingBatch(ctx, tenant, pass, state);
            if (!batch.length) break;
            const last = batch[batch.length - 1];
            state = { createdAt: last.createdAt, _id: last._id };

            const decisions = await ctx.classifier.classifyBatch(tenant.oid, batch);
            decisions.forEach((decision) => recordDecision(ctx, stats, decision));
            const eligible = decisions.filter((decision) => decision.eligible);
            const allowed = ctx.remainingBookingCap(stats);
            const toProcess = eligible.slice(0, allowed);
            if (eligible.length > toProcess.length) {
                stats.capped = true;
                ctx.bookings.capped = true;
            }
            await processEligibleBatch(ctx, tenant, stats, toProcess, decisions);
            await ctx.persist();
            if (ctx.pauseMs && !ctx.dryRun) await sleep(ctx.pauseMs);
        }
    }
}

/* ------------------------------------------------------------------ */
/* Orphan (leftover) sweeps                                             */
/* ------------------------------------------------------------------ */

/**
 * Returns the keys for which NO booking exists anywhere (bookingId is unique
 * system-wide). Tries exact, trimmed, upper/lower case, booking _id and finally
 * a case-insensitive comparison, so a record is never called an orphan just
 * because its id is written differently.
 */
export async function findMissingBookingKeys(keys, { thorough = true } = {}) {
    const remaining = new Set(keys.filter((key) => typeof key === "string" && key.trim()));
    if (!remaining.size) return [];

    const variantToKeys = new Map();
    for (const key of remaining) {
        const trimmed = key.trim();
        for (const variant of uniq([key, trimmed, trimmed.toUpperCase(), trimmed.toLowerCase()])) {
            if (!variantToKeys.has(variant)) variantToKeys.set(variant, []);
            variantToKeys.get(variant).push(key);
        }
    }
    for (const chunk of chunks([...variantToKeys.keys()], QUERY_CHUNK)) {
        const found = await coll("testbookings").find({ bookingId: { $in: chunk } }, { projection: { _id: 0, bookingId: 1 } }).toArray();
        found.forEach((doc) => (variantToKeys.get(doc.bookingId) || []).forEach((key) => remaining.delete(key)));
    }

    const hexKeys = [...remaining].filter((key) => HEX24.test(key.trim()));
    for (const chunk of chunks(hexKeys, QUERY_CHUNK)) {
        const found = await coll("testbookings")
            .find({ _id: { $in: chunk.map((key) => new mongoose.Types.ObjectId(key.trim())) } }, { projection: { _id: 1 } })
            .toArray();
        const foundSet = new Set(found.map((doc) => idString(doc._id).toLowerCase()));
        chunk.forEach((key) => foundSet.has(key.trim().toLowerCase()) && remaining.delete(key));
    }

    if (thorough && remaining.size) {
        for (const chunk of chunks([...remaining], REGEX_CHUNK)) {
            const pattern = new RegExp(`^\\s*(?:${chunk.map((key) => escapeRegex(key.trim())).join("|")})\\s*$`, "i");
            const found = await coll("testbookings").find({ bookingId: pattern }, { projection: { _id: 0, bookingId: 1 } }).toArray();
            const foundSet = new Set(found.map((doc) => String(doc.bookingId).trim().toLowerCase()));
            chunk.forEach((key) => foundSet.has(key.trim().toLowerCase()) && remaining.delete(key));
        }
    }
    return [...remaining];
}

async function processOrphanKeys(ctx, spec, tenantValue, stats, missingKeys) {
    const collection = coll(spec.key);
    for (const keyChunk of chunks(missingKeys, ORPHAN_DOC_CHUNK)) {
        if (await ctx.shouldStop()) return;
        const capLeft = ctx.remainingOrphanCap(spec.key);
        if (capLeft <= 0) return;
        const docs = await collection
            .find({ tenantId: tenantValue, [spec.linkField]: { $in: keyChunk } }, { projection: spec.projection })
            .toArray();

        const byRetention = { general: [], documented: [] };
        for (const doc of docs) {
            const ageReference = getAgeReference(doc, spec.ageFields);
            const retention = spec.isDocumented(doc) ? "documented" : "general";
            if (isEligible(ageReference, retention, ctx.cutoffs)) byRetention[retention].push(doc);
            else addCounter(ctx.orphansKept, spec.key, { count: 1, bytes: 0 });
        }
        let candidates = [...byRetention.general, ...byRetention.documented].slice(0, capLeft);
        if (!candidates.length) continue;

        if (spec.hasAttachments) {
            const outcome = await handleAttachmentFiles(ctx, candidates.filter((doc) => (doc.attachments || []).some((a) => a?.publicId)));
            candidates = candidates.filter((doc) => !outcome.failedDocIds.has(idString(doc._id)));
        }
        // Re-check right before deleting that the booking is still missing.
        const stillMissing = new Set(await findMissingBookingKeys(uniq(candidates.map((doc) => doc[spec.linkField])), { thorough: false }));
        candidates = candidates.filter((doc) => stillMissing.has(doc[spec.linkField]));

        const candidateIds = new Set(candidates.map((doc) => idString(doc._id)));
        for (const retention of ["general", "documented"]) {
            const ids = byRetention[retention].filter((doc) => candidateIds.has(idString(doc._id))).map((doc) => doc._id);
            if (!ids.length) continue;
            const cutoff = retention === "documented" ? ctx.cutoffs.documentedCutoff : ctx.cutoffs.generalCutoff;
            const guard = ageGuardFilter(spec.ageFields, cutoff);
            const filter = {
                _id: { $in: ids, $lt: guard._id.$lt },
                tenantId: tenantValue,
                [spec.linkField]: { $in: [...stillMissing] },
                $and: guard.$and,
            };
            ctx.addOrphanData(stats, spec.key, await removeDocs(ctx, spec.key, filter));
        }
    }
}

async function sweepCollectionForTenant(ctx, spec, tenant) {
    const collection = coll(spec.key);
    const stats = ctx.statsFor(tenant);
    const hint = await hasIndexNamedOrKey(collection, spec.hint);
    const tenantValues = tenant ? tenant.variants : [null];
    for (const tenantValue of tenantValues) {
        let lastKey = "";
        while (true) {
            if (await ctx.shouldStop()) return;
            if (ctx.remainingOrphanCap(spec.key) <= 0) return;
            let cursor = collection
                .find({ tenantId: tenantValue, [spec.linkField]: { $gt: lastKey } }, { projection: { _id: 0, [spec.linkField]: 1 } })
                .sort({ tenantId: 1, [spec.linkField]: 1 })
                .limit(ORPHAN_KEY_PAGE);
            if (hint) cursor = cursor.hint(hint);
            const page = await cursor.toArray();
            if (!page.length) break;
            lastKey = page[page.length - 1][spec.linkField];
            const keys = uniq(page.map((doc) => doc[spec.linkField]).filter((key) => typeof key === "string" && key.trim()));
            const missing = await findMissingBookingKeys(keys);
            if (missing.length) await processOrphanKeys(ctx, spec, tenantValue, stats, missing);
            await ctx.persist();
            if (typeof lastKey !== "string") break;
        }
    }
}

/** Entered test values whose booking (_id) no longer exists. Always kept 12 months (they carry no documented flag). */
async function sweepBookedValues(ctx) {
    const key = "bookedtestsvalues";
    const collection = coll(key);
    const stats = ctx.statsFor(null);
    const cutoff = ctx.cutoffs.documentedCutoff;
    const maxId = objectIdFromDate(cutoff);
    let last = new mongoose.Types.ObjectId("000000000000000000000000");
    const hint = await hasIndexNamedOrKey(collection, { BookingId: 1 });
    while (true) {
        if (await ctx.shouldStop()) return;
        const capLeft = ctx.remainingOrphanCap(key);
        if (capLeft <= 0) return;
        let cursor = collection
            .find({ BookingId: { $gt: last } }, { projection: { _id: 0, BookingId: 1 } })
            .sort({ BookingId: 1 })
            .limit(ORPHAN_KEY_PAGE);
        if (hint) cursor = cursor.hint(hint);
        const page = await cursor.toArray();
        if (!page.length) break;
        last = page[page.length - 1].BookingId;
        const ids = uniq(page.map((doc) => idString(doc.BookingId))).map((id) => new mongoose.Types.ObjectId(id));
        const existing = await coll("testbookings").find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray();
        const existingSet = new Set(existing.map((doc) => idString(doc._id)));
        const missing = ids.filter((id) => !existingSet.has(idString(id)) && id.getTimestamp() < cutoff);
        if (missing.length) {
            const docs = await collection.find({ BookingId: { $in: missing }, _id: { $lt: maxId } }, { projection: { _id: 1 } }).limit(capLeft).toArray();
            if (docs.length) {
                const filter = { _id: { $in: docs.map((doc) => doc._id), $lt: maxId }, BookingId: { $in: missing, $lt: maxId } };
                ctx.addOrphanData(stats, key, await removeDocs(ctx, key, filter));
            }
        }
        await ctx.persist();
    }
}

/** LIS records whose barcode no booking / accepted sample uses any more, older than the normal retention. */
async function sweepLis(ctx) {
    const key = "lisdata";
    if (!ctx.barcodeIndex) {
        ctx.warnOnce("lis-index", "LIS machine data was skipped because the barcode index could not be created. Run 'Optimize' and try again.");
        return;
    }
    const collection = coll(key);
    const stats = ctx.statsFor(null);
    const cutoff = ctx.cutoffs.generalCutoff;
    const maxId = objectIdFromDate(cutoff);
    let lastId = null;
    while (true) {
        if (await ctx.shouldStop()) return;
        const capLeft = ctx.remainingOrphanCap(key);
        if (capLeft <= 0) return;
        const page = await collection
            .find({ _id: { $lt: maxId, ...(lastId ? { $gt: lastId } : {}) } }, { projection: { _id: 1, "lisData.sample_id": 1, createdAt: 1, updatedAt: 1 } })
            .sort({ _id: 1 })
            .limit(ctx.batchSize * 4)
            .toArray();
        if (!page.length) break;
        lastId = page[page.length - 1]._id;
        const codeOf = (doc) => {
            const value = doc?.lisData?.sample_id;
            return value === null || value === undefined ? "" : String(value).trim();
        };
        const codes = uniq(page.map(codeOf).filter(Boolean));
        const used = codes.length ? await barcodesInUse(codes) : new Set();
        const eligibleIds = page
            .filter((doc) => !used.has(codeOf(doc)))
            .filter((doc) => isEligible(getAgeReference(doc, ["createdAt", "updatedAt"]), "general", ctx.cutoffs))
            .map((doc) => doc._id)
            .slice(0, capLeft);
        if (eligibleIds.length) {
            const guard = ageGuardFilter(["createdAt", "updatedAt"], cutoff);
            const filter = { _id: { $in: eligibleIds, $lt: guard._id.$lt }, $and: guard.$and };
            ctx.addOrphanData(stats, key, await removeDocs(ctx, key, filter));
        }
        await ctx.persist();
        if (ctx.pauseMs && !ctx.dryRun) await sleep(ctx.pauseMs);
    }
}

async function runOrphanSweeps(ctx, bookingTenants) {
    ctx.setPhase("orphans", "Looking for leftover records whose booking no longer exists");
    const specs = ORPHAN_SPECS.filter((spec) => ctx.orphanCategories.has(spec.category));
    const known = new Map(bookingTenants.map((tenant) => [tenant.key, tenant]));
    for (const spec of specs) {
        if (await ctx.shouldStop()) return;
        ctx.progress.message = `Leftover check: ${collectionLabel(spec.key)}`;
        let tenants = bookingTenants;
        let includeNoTenant = false;
        if (ctx.allTenants) {
            const { keys, hasNone } = await distinctTenantKeys(coll(spec.key));
            const unknown = keys.filter((key) => !known.has(key));
            if (unknown.length) (await describeTenants(unknown)).forEach((tenant) => known.set(tenant.key, tenant));
            tenants = keys.map((key) => known.get(key)).filter(Boolean);
            includeNoTenant = hasNone;
        }
        for (const tenant of tenants) {
            if (await ctx.shouldStop()) return;
            await sweepCollectionForTenant(ctx, spec, tenant);
        }
        if (includeNoTenant) await sweepCollectionForTenant(ctx, spec, null);
    }
    if (ctx.allTenants) {
        if (ctx.orphanCategories.has("results")) {
            ctx.progress.message = "Leftover check: entered test values";
            await sweepBookedValues(ctx);
        }
        if (ctx.orphanCategories.has("lis")) {
            ctx.progress.message = "Leftover check: LIS machine data";
            await sweepLis(ctx);
        }
    } else {
        ctx.info.push("Entered-test-value and LIS leftovers are only checked when all labs are selected (they are not stored per lab).");
    }
}

/* ------------------------------------------------------------------ */
/* Entry points                                                         */
/* ------------------------------------------------------------------ */

/**
 * options = {
 *   runId, dryRun, trigger, policy, cutoffs, categories, tenantIds,
 *   limits: { maxBookings, perTenant: { [tenantHex]: n }, orphans: { [collection]: n } },
 *   batchSize, pauseBetweenBatchesMs, deleteCloudinaryFiles,
 * }
 * hooks = { onProgress(snapshot), isCancelled(), deleteFile(publicId, resourceType), snapshotStorage() }
 */
export async function executeCleanup(options, hooks = {}) {
    const ctx = new RunContext(options, hooks);
    let failure = null;
    let storageBefore = null;
    let storageAfter = null;
    let indexes = null;
    try {
        ctx.setPhase("preparing", "Preparing indexes");
        await ctx.persist(true);
        indexes = await ensureRecommendedIndexes({ onlyRequired: true });
        indexes.created.forEach((item) => ctx.info.push(`Created index ${item.name} on ${item.collection} (${item.ms} ms).`));
        indexes.failed.forEach((item) => ctx.warn(`Could not create index ${item.name} on ${item.collection}: ${item.error}`));
        ctx.scanIndex = await hasIndexNamedOrKey(coll("testbookings"), { tenantId: 1, createdAt: 1, _id: 1 });
        ctx.barcodeIndex = await hasIndexNamedOrKey(coll("testbookings"), { "tableData.barcodeId": 1 });

        if (!ctx.dryRun && typeof hooks.snapshotStorage === "function") {
            storageBefore = await hooks.snapshotStorage().catch(() => null);
        }

        ctx.setPhase("tenants", "Finding labs (tenants)");
        const tenants = await resolveTenants(ctx);
        ctx.progress.tenantCount = tenants.length;

        if (ctx.bookingMode) {
            for (let index = 0; index < tenants.length; index += 1) {
                if (await ctx.shouldStop()) break;
                await processTenantBookings(ctx, tenants[index], index, tenants.length);
            }
        }
        if (ctx.categories.has("orphans") && !(await ctx.shouldStop())) {
            await runOrphanSweeps(ctx, tenants);
        }
    } catch (error) {
        failure = error;
        ctx.error("engine", error);
    }

    if (!ctx.dryRun && typeof hooks.snapshotStorage === "function") {
        storageAfter = await hooks.snapshotStorage().catch(() => null);
    }
    ctx.setPhase(failure ? "failed" : ctx.critical ? "stopped" : ctx.cancelled ? "cancelled" : "done");
    if (ctx.bookings.guardBlocked) {
        ctx.verification.notes.push(`${ctx.bookings.guardBlocked} booking(s) were skipped by the database safety check.`);
    }
    await ctx.persist(true);

    return {
        failed: Boolean(failure),
        failure: failure ? failure.message || String(failure) : null,
        critical: ctx.critical,
        cancelled: ctx.cancelled,
        summary: ctx.summary(),
        tenants: ctx.tenantList(),
        orphans: ctx.orphans,
        cloudinary: ctx.cloudinary,
        verification: ctx.verification,
        warnings: [...ctx.info, ...ctx.warnings],
        errors: ctx.errors,
        indexes: indexes ? { created: indexes.created, failed: indexes.failed } : null,
        storageBefore,
        storageAfter,
    };
}

/** Explains, for one booking, which rule applies and what would be deleted. Read-only. */
export async function explainBooking(input, { policy, cutoffs }) {
    const text = String(input ?? "").trim();
    if (!text) return null;
    let booking = await coll("testbookings").findOne({ bookingId: text }, { projection: BOOKING_PROJECTION });
    if (!booking && HEX24.test(text)) {
        booking = await coll("testbookings").findOne({ _id: new mongoose.Types.ObjectId(text) }, { projection: BOOKING_PROJECTION });
    }
    if (!booking) {
        booking = await coll("testbookings").findOne(
            { bookingId: new RegExp(`^\\s*${escapeRegex(text)}\\s*$`, "i") },
            { projection: BOOKING_PROJECTION }
        );
    }
    if (!booking) return null;

    const classifier = new BookingClassifier({ policy, cutoffs });
    const tenantId = booking.tenantId || null;
    if (tenantId) await classifier.prepareTenant(tenantId);
    const [decision] = await classifier.classifyBatch(tenantId, [booking], { detailed: true });

    const linked = {};
    if (tenantId) {
        const tenant = { key: idString(tenantId), oid: tenantId, variants: tenantVariants(tenantId), name: "" };
        const ctxLike = { categories: expandCategories(["bookings"]) };
        for (const [key, filter] of linkedFilters(ctxLike, tenant, [decision])) {
            linked[key] = { label: collectionLabel(key), count: await coll(key).countDocuments(filter) };
        }
        const barcodes = decision.barcodes || [];
        linked.lisdata = {
            label: collectionLabel("lisdata"),
            count: barcodes.length ? await coll("lisdata").countDocuments({ "lisData.sample_id": { $in: sampleIdVariants(barcodes) } }) : 0,
        };
    }
    const tenantDoc = tenantId
        ? await Tenant.collection.findOne({ _id: tenantId }, { projection: { name: 1, code: 1 } })
        : null;

    return {
        booking: {
            _id: booking._id,
            bookingId: booking.bookingId,
            patientName: booking.patientName || "",
            status: booking.status || "",
            createdAt: booking.createdAt || null,
            date: booking.date || null,
            tenantId,
            tenantName: tenantDoc?.name || "",
            items: (booking.tableData || []).map((row) => ({ barcode: row.barcodeId, tests: row.testName })),
        },
        decision: {
            cls: decision.cls,
            classLabel: RETENTION_CLASSES[decision.cls]?.label || decision.cls,
            retention: decision.retention,
            reason: decision.reason,
            documentedTests: decision.documentedTests,
            exceptionTests: decision.exceptionTests,
            ageReference: decision.ageReference,
            eligible: tenantId ? decision.eligible : false,
            eligibleFrom: decision.eligibleFrom,
            cutoff: decision.cutoff,
            evidence: decision.evidence,
            note: tenantId ? "" : "This booking has no lab (tenantId), so it is never deleted automatically.",
        },
        linked,
        attachmentFormat: ATTACHMENT_FORMAT,
        objectIdTime: objectIdToDate(booking._id),
    };
}
