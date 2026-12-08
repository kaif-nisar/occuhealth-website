import { ApiResponse } from "../utils/ApiResponse.js";
import { DataCleanupManifest, DataCleanupRun } from "../models/dataCleanup.model.js";
import { CATEGORY_DEFINITIONS, PROTECTED_DATA } from "../services/dataCleanup/registry.js";
import { RETENTION_CLASSES, computeCutoffs, normalizePolicy } from "../services/dataCleanup/policy.js";
import { getSettingsDoc, publicSettings, updateSettings } from "../services/dataCleanup/settings.js";
import {
    getIndexHealth,
    getOverview,
    getTenantUsage,
    listTenantsForPicker,
} from "../services/dataCleanup/insights.js";
import { getActiveRun, markStaleRuns, requestCancel } from "../services/dataCleanup/jobRunner.js";
import {
    COMPACT_EXPLANATION,
    CONFIRM_TEXT,
    explain,
    isValidObjectId,
    startCleanup,
    startOptimize,
    startPreview,
} from "../services/dataCleanup/service.js";
import { getScheduleInfo } from "../services/dataCleanup/scheduler.js";

/*
 * Super Admin -> Data Cleanup API. Mounted at /api/v1/data-cleanup behind
 * verifySuperAdmin + authorizeRoles(["superAdmin"]).
 */

const handler = (fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (error) {
        const status = Number(error?.statusCode) || 500;
        if (status >= 500) console.error("[data-cleanup] request failed:", error);
        res.status(status).json({
            success: false,
            statusCode: status,
            message: status >= 500 ? `Data cleanup error: ${error?.message || "unexpected error"}` : error.message,
        });
    }
};

const ok = (res, data, message = "OK", status = 200) => res.status(status).json(new ApiResponse(status, data, message));
const wantsRefresh = (req) => req.query.refresh === "1" || req.query.refresh === "true";

const RUN_LIST_FIELDS = "type trigger status dryRun requestedBy scope cutoffs summary.bookings summary.totals summary.cloudinary verification.passed cancelRequested startedAt finishedAt durationMs previewRunId consumedByRunId createdAt warnings";

export const getCleanupSettings = handler(async (req, res) => {
    const settings = publicSettings(await getSettingsDoc());
    const policy = normalizePolicy(settings.policy);
    ok(res, {
        settings,
        cutoffs: computeCutoffs(policy, new Date()),
        schedule: getScheduleInfo(settings),
        categories: CATEGORY_DEFINITIONS,
        retentionClasses: RETENTION_CLASSES,
        protectedData: PROTECTED_DATA,
        confirmText: CONFIRM_TEXT,
        compactExplanation: COMPACT_EXPLANATION,
    });
});

export const saveCleanupSettings = handler(async (req, res) => {
    const result = await updateSettings(req.body || {}, req.user);
    if (result.errors?.length) {
        return res.status(400).json({ success: false, statusCode: 400, message: result.errors.join(" "), errors: result.errors });
    }
    ok(res, { settings: result.settings, schedule: getScheduleInfo(result.settings) }, "Settings saved");
});

export const getInsights = handler(async (req, res) => {
    const settings = publicSettings(await getSettingsDoc());
    ok(res, await getOverview({ storageQuotaGB: settings.storageQuotaGB, refresh: wantsRefresh(req) }));
});

export const getTenantInsights = handler(async (req, res) => {
    const settings = publicSettings(await getSettingsDoc());
    const { generalCutoff } = computeCutoffs(settings.policy, new Date());
    ok(res, await getTenantUsage({ generalCutoff, refresh: wantsRefresh(req) }));
});

export const getIndexInsights = handler(async (req, res) => {
    ok(res, { collections: await getIndexHealth({ refresh: wantsRefresh(req) }), compactExplanation: COMPACT_EXPLANATION });
});

export const getTenants = handler(async (req, res) => {
    ok(res, await listTenantsForPicker());
});

export const createPreview = handler(async (req, res) => {
    const run = await startPreview(req.body || {}, req.user);
    ok(res, { runId: run._id, run }, "Preview started", 202);
});

export const createCleanup = handler(async (req, res) => {
    const run = await startCleanup(req.body || {}, req.user);
    ok(res, { runId: run._id, run }, "Cleanup started", 202);
});

export const createOptimize = handler(async (req, res) => {
    const run = await startOptimize(req.body || {}, req.user);
    ok(res, { runId: run._id, run }, "Optimize started", 202);
});

export const listRuns = handler(async (req, res) => {
    await markStaleRuns().catch(() => 0);
    const filter = {};
    if (["preview", "cleanup", "optimize"].includes(req.query.type)) filter.type = req.query.type;
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 30));
    const runs = await DataCleanupRun.find(filter).sort({ createdAt: -1 }).limit(limit).select(RUN_LIST_FIELDS).lean();
    ok(res, runs);
});

export const getRun = handler(async (req, res) => {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid run id." });
    const run = await DataCleanupRun.findById(req.params.id).lean();
    if (!run) return res.status(404).json({ success: false, message: "Run not found." });
    ok(res, run);
});

export const cancelRun = handler(async (req, res) => {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid run id." });
    const done = await requestCancel(req.params.id);
    if (!done) return res.status(409).json({ success: false, message: "This job is not running." });
    ok(res, { cancelRequested: true }, "Stop requested. The job stops after the current batch.");
});

export const explainBookingRetention = handler(async (req, res) => {
    const bookingId = String(req.query.bookingId || "").trim();
    if (!bookingId || bookingId.length > 100) return res.status(400).json({ success: false, message: "Enter a booking id." });
    const result = await explain(bookingId);
    if (!result) {
        const deleted = await DataCleanupManifest.findOne({ bookingId }).sort({ deletedAt: -1 }).lean();
        if (deleted) return ok(res, { deleted }, "This booking was deleted by the data cleanup.");
        return res.status(404).json({ success: false, message: "No booking with this id was found." });
    }
    ok(res, result);
});

export const getStatus = handler(async (req, res) => {
    await markStaleRuns().catch(() => 0);
    const settings = publicSettings(await getSettingsDoc());
    ok(res, { active: await getActiveRun(), schedule: getScheduleInfo(settings), settings });
});
