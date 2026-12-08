import mongoose from "mongoose";
import { DataCleanupRun, DataCleanupSetting } from "../../models/dataCleanup.model.js";
import { executeCleanup, explainBooking } from "./engine.js";
import { COMPACT_EXPLANATION, executeOptimize, getStorageSnapshot, invalidateInsights } from "./insights.js";
import { JobBusyError, startJob } from "./jobRunner.js";
import { CATEGORY_KEYS, DATA_CATEGORY_KEYS, expandCategories } from "./registry.js";
import { actorOf, getSettingsDoc, pauseAutoMode, publicSettings } from "./settings.js";
import { clampCutoffsToFloors, computeCutoffs, normalizePolicy } from "./policy.js";

/*
 * Orchestration used by the controller and the scheduler.
 *
 * Manual delete is always two steps:
 *   1. preview  -> dry run, nothing changes, shows exactly what would be deleted;
 *   2. cleanup  -> needs that preview (max 60 minutes old, unused, same policy)
 *                  and the typed confirmation "DELETE". It can never delete more
 *                  bookings (per lab) or leftovers (per collection) than the preview showed.
 */

const HEX24 = /^[a-f0-9]{24}$/i;
const PREVIEW_VALID_MS = 60 * 60 * 1000;
const AUTO_MIN_GAP_MS = 20 * 60 * 60 * 1000;
export const CONFIRM_TEXT = "DELETE";

export class ServiceError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

const samePolicy = (a, b) => JSON.stringify(normalizePolicy(a)) === JSON.stringify(normalizePolicy(b));

function parseScope(body = {}) {
    const categories = Array.isArray(body.categories) ? [...new Set(body.categories.map(String))] : [];
    const unknown = categories.filter((key) => !CATEGORY_KEYS.includes(key));
    if (unknown.length) throw new ServiceError(400, `Unknown categories: ${unknown.join(", ")}`);
    if (!categories.length) throw new ServiceError(400, "Select at least one category.");
    const tenantIds = Array.isArray(body.tenantIds) ? [...new Set(body.tenantIds.map((id) => String(id).trim().toLowerCase()))] : [];
    const invalid = tenantIds.filter((id) => !HEX24.test(id));
    if (invalid.length) throw new ServiceError(400, "Invalid lab (tenant) id in the selection.");
    return { categories, tenantIds };
}

/** Keeps the run document well below MongoDB's 16 MB limit when there are many labs. */
function compactTenants(tenants = []) {
    const sampleLimit = tenants.length > 200 ? 3 : tenants.length > 60 ? 8 : 25;
    return tenants.map((tenant) => ({
        ...tenant,
        samples: {
            deleted: (tenant.samples?.deleted || []).slice(0, sampleLimit),
            kept: (tenant.samples?.kept || []).slice(0, sampleLimit),
        },
    }));
}

function engineHooks(handle) {
    return {
        isCancelled: handle.isCancelled,
        snapshotStorage: getStorageSnapshot,
        onProgress: (snapshot) => {
            const patch = { progress: snapshot.progress, summary: snapshot.summary };
            if (snapshot.tenants) patch.tenants = compactTenants(snapshot.tenants);
            return handle.onProgress(patch);
        },
    };
}

function finalState(result) {
    const status = result.failed || result.critical ? "failed" : result.cancelled ? "cancelled" : "completed";
    const errorLog = [...(result.errors || [])];
    if (result.critical) errorLog.unshift({ scope: "verification", message: result.critical, at: new Date() });
    return {
        status,
        $set: {
            summary: result.summary,
            tenants: compactTenants(result.tenants),
            orphans: result.summary?.orphans || {},
            cloudinary: result.cloudinary,
            verification: result.verification,
            warnings: result.warnings,
            errorLog,
            storageBefore: result.storageBefore,
            storageAfter: result.storageAfter,
            optimize: result.indexes ? { indexes: result.indexes } : {},
        },
    };
}

function engineOptions(settings, extra) {
    return {
        batchSize: settings.batchSize,
        pauseBetweenBatchesMs: settings.pauseBetweenBatchesMs,
        deleteCloudinaryFiles: settings.deleteCloudinaryFiles,
        ...extra,
    };
}

/* ------------------------------------------------------------------ */

export async function startPreview(body, user) {
    const scope = parseScope(body);
    const settings = publicSettings(await getSettingsDoc());
    const policy = normalizePolicy(settings.policy);
    const cutoffs = computeCutoffs(policy, new Date());
    return startJob(
        { type: "preview", trigger: "manual", dryRun: true, requestedBy: actorOf(user), scope, policy, cutoffs },
        {
            execute: async (handle) => finalState(await executeCleanup(
                engineOptions(settings, { runId: handle.runId, dryRun: true, trigger: "manual", policy, cutoffs, ...scope }),
                engineHooks(handle)
            )),
        }
    );
}

export async function startCleanup(body, user) {
    if (String(body?.confirmText || "").trim() !== CONFIRM_TEXT) {
        throw new ServiceError(400, `Type ${CONFIRM_TEXT} to confirm the permanent deletion.`);
    }
    const previewRunId = String(body?.previewRunId || "");
    if (!HEX24.test(previewRunId)) throw new ServiceError(400, "A preview is required before deleting.");
    const preview = await DataCleanupRun.findById(previewRunId).lean();
    if (!preview || preview.type !== "preview") throw new ServiceError(404, "Preview not found.");
    if (preview.status !== "completed") throw new ServiceError(409, "This preview did not complete. Run a new preview.");
    if (preview.consumedByRunId) throw new ServiceError(409, "This preview was already used. Run a new preview.");
    if (!preview.finishedAt || Date.now() - new Date(preview.finishedAt).getTime() > PREVIEW_VALID_MS) {
        throw new ServiceError(409, "This preview is older than 60 minutes. Run a new preview.");
    }

    const settings = publicSettings(await getSettingsDoc());
    const policy = normalizePolicy(settings.policy);
    if (!samePolicy(policy, preview.policy)) {
        throw new ServiceError(409, "Retention rules were changed after this preview. Run a new preview.");
    }

    const summary = preview.summary || {};
    const perTenant = {};
    (preview.tenants || []).forEach((tenant) => {
        if (tenant.tenantId && tenant.processed > 0) perTenant[tenant.tenantId] = tenant.processed;
    });
    const orphans = {};
    Object.entries(summary.orphans || {}).forEach(([key, value]) => {
        if (value?.count > 0) orphans[key] = value.count;
    });
    const maxBookings = Number(summary.bookings?.processed || 0);
    if (!maxBookings && !Object.keys(orphans).length) {
        throw new ServiceError(400, "The preview found nothing to delete.");
    }

    const scope = { categories: preview.scope?.categories || [], tenantIds: preview.scope?.tenantIds || [] };
    const cutoffs = clampCutoffsToFloors(preview.cutoffs, new Date());
    const limits = { maxBookings, perTenant, orphans };

    return startJob(
        { type: "cleanup", trigger: "manual", dryRun: false, requestedBy: actorOf(user), scope, policy, cutoffs, limits, previewRunId: preview._id },
        {
            prepare: async (runId) => {
                const claimed = await DataCleanupRun.findOneAndUpdate(
                    { _id: preview._id, status: "completed", consumedByRunId: null },
                    { $set: { consumedByRunId: runId } },
                    { new: true }
                );
                if (!claimed) throw new ServiceError(409, "This preview was already used. Run a new preview.");
            },
            execute: async (handle) => finalState(await executeCleanup(
                engineOptions(settings, { runId: handle.runId, dryRun: false, trigger: "manual", policy, cutoffs, limits, ...scope }),
                engineHooks(handle)
            )),
            onFinished: async () => invalidateInsights(),
        }
    );
}

export async function startOptimize(body, user, { trigger = "manual" } = {}) {
    const compact = Array.isArray(body?.compact) ? body.compact.map(String).filter(Boolean).slice(0, 50) : [];
    const options = {
        createIndexes: body?.createIndexes !== false,
        clearPlanCache: body?.clearPlanCache !== false,
        compact,
    };
    return startJob(
        { type: "optimize", trigger, requestedBy: actorOf(user), scope: options },
        {
            execute: async (handle) => {
                const result = await executeOptimize(options, {
                    isCancelled: handle.isCancelled,
                    onProgress: (progress) => handle.onProgress({ progress }),
                });
                return {
                    status: result.cancelled ? "cancelled" : "completed",
                    $set: {
                        optimize: result,
                        warnings: result.warnings,
                        errorLog: result.errors.map((message) => ({ scope: "optimize", message, at: new Date() })),
                        progress: { phase: "done" },
                    },
                };
            },
        }
    );
}

export async function explain(bookingId) {
    const settings = publicSettings(await getSettingsDoc());
    const policy = normalizePolicy(settings.policy);
    const cutoffs = computeCutoffs(policy, new Date());
    return explainBooking(bookingId, { policy, cutoffs });
}

export { COMPACT_EXPLANATION };

/* ------------------------------------------------------------------ */
/* Auto mode                                                            */
/* ------------------------------------------------------------------ */

const weekdayIn = (date, timezone) => {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }).format(date);
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(name);
};

/**
 * Starts the daily automatic cleanup if it is due. Safe to call from every
 * server instance: the job lock plus an atomic "claim" on the settings
 * document make sure only one run happens per day.
 */
export async function runAutoCleanupIfDue({ now = new Date(), occurrence } = {}) {
    const doc = await getSettingsDoc();
    const settings = publicSettings(doc);
    if (!settings.autoCleanupEnabled) return { started: false, reason: "disabled" };
    if (settings.autoPausedReason) return { started: false, reason: "paused" };
    if (settings.lastAutoRunAt && now.getTime() - new Date(settings.lastAutoRunAt).getTime() < AUTO_MIN_GAP_MS) {
        return { started: false, reason: "already-ran" };
    }

    const policy = normalizePolicy(settings.policy);
    const cutoffs = computeCutoffs(policy, now);
    const sweepDay = settings.autoOrphanSweepWeekday;
    const includeOrphans = settings.autoIncludeOrphans && (sweepDay === -1 || weekdayIn(now, settings.timezone) === sweepDay);
    const categories = [...new Set([...settings.autoCategories, ...(includeOrphans ? ["orphans"] : [])])];
    if (![...expandCategories(categories)].some((key) => DATA_CATEGORY_KEYS.includes(key) || key === "bookings")) {
        return { started: false, reason: "no-categories" };
    }
    const scope = { categories, tenantIds: [] };
    const limits = { maxBookings: settings.maxBookingsPerAutoRun };
    const claimBefore = new Date(now.getTime() - AUTO_MIN_GAP_MS);

    try {
        const run = await startJob(
            { type: "cleanup", trigger: "auto", dryRun: false, requestedBy: { id: null, name: "Auto cleanup" }, scope, policy, cutoffs, limits },
            {
                prepare: async (runId) => {
                    const claimed = await DataCleanupSetting.findOneAndUpdate(
                        {
                            key: "global",
                            autoCleanupEnabled: true,
                            autoPausedReason: { $in: ["", null] },
                            $or: [{ lastAutoRunAt: null }, { lastAutoRunAt: { $lt: claimBefore } }],
                        },
                        { $set: { lastAutoRunAt: now, lastAutoRunId: runId, lastAutoRunStatus: "running" } },
                        { new: true }
                    );
                    if (!claimed) throw new ServiceError(409, "auto-run-claimed-elsewhere");
                },
                execute: async (handle) => finalState(await executeCleanup(
                    engineOptions(settings, { runId: handle.runId, dryRun: false, trigger: "auto", policy, cutoffs, limits, ...scope }),
                    engineHooks(handle)
                )),
                onFinished: async (finished) => {
                    invalidateInsights();
                    await DataCleanupSetting.updateOne({ key: "global" }, { $set: { lastAutoRunStatus: finished?.status || "unknown" } });
                    const critical = (finished?.errorLog || []).find((entry) => entry.scope === "verification");
                    if (critical) {
                        await pauseAutoMode(`Auto cleanup paused after a safety check failed on ${new Date().toISOString().slice(0, 10)}: ${critical.message}`);
                        return;
                    }
                    if (finished?.status === "completed" && settings.autoOptimizeAfterCleanup) {
                        await startOptimize({ createIndexes: true, clearPlanCache: true, compact: [] }, null, { trigger: "auto" }).catch(() => {});
                    }
                },
            }
        );
        return { started: true, runId: run._id, occurrence };
    } catch (error) {
        if (error instanceof JobBusyError) return { started: false, reason: "busy" };
        if (error instanceof ServiceError && error.message === "auto-run-claimed-elsewhere") return { started: false, reason: "claimed" };
        throw error;
    }
}

export const isValidObjectId = (value) => HEX24.test(String(value || "")) && mongoose.isValidObjectId(String(value));
