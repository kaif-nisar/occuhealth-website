import { DataCleanupRun, DataCleanupSetting } from "../../models/dataCleanup.model.js";
import { CATEGORY_KEYS } from "./registry.js";
import { POLICY_LIMITS, normalizeKeywords, normalizePolicy } from "./policy.js";

/*
 * Settings of the data cleanup feature (one document, key "global").
 * Every value is validated here; the policy floors are enforced again by the
 * engine on every run, so a bad value in the database can never shorten retention.
 */

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const AUTO_CATEGORY_KEYS = CATEGORY_KEYS.filter((key) => key !== "orphans");

export async function getSettingsDoc() {
    return DataCleanupSetting.findOneAndUpdate(
        { key: "global" },
        { $setOnInsert: { key: "global" } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
}

export function isValidTimezone(timezone) {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: String(timezone) });
        return true;
    } catch {
        return false;
    }
}

export function publicSettings(doc) {
    const policy = normalizePolicy(doc?.policy || {});
    return {
        policy,
        policyLimits: POLICY_LIMITS,
        autoCleanupEnabled: Boolean(doc?.autoCleanupEnabled),
        autoPausedReason: doc?.autoPausedReason || "",
        scheduleTime: TIME_PATTERN.test(doc?.scheduleTime || "") ? doc.scheduleTime : "02:30",
        timezone: isValidTimezone(doc?.timezone) ? doc.timezone : "Asia/Kolkata",
        autoCategories: (doc?.autoCategories || ["bookings"]).filter((key) => AUTO_CATEGORY_KEYS.includes(key)),
        autoIncludeOrphans: doc?.autoIncludeOrphans !== false,
        autoOrphanSweepWeekday: Number.isInteger(doc?.autoOrphanSweepWeekday) ? doc.autoOrphanSweepWeekday : 0,
        maxBookingsPerAutoRun: doc?.maxBookingsPerAutoRun || 25000,
        autoOptimizeAfterCleanup: Boolean(doc?.autoOptimizeAfterCleanup),
        deleteCloudinaryFiles: doc?.deleteCloudinaryFiles !== false,
        batchSize: doc?.batchSize || 250,
        pauseBetweenBatchesMs: doc?.pauseBetweenBatchesMs ?? 150,
        storageQuotaGB: doc?.storageQuotaGB ?? null,
        updatedBy: doc?.updatedBy || null,
        updatedAt: doc?.updatedAt || null,
        lastAutoRunAt: doc?.lastAutoRunAt || null,
        lastAutoRunId: doc?.lastAutoRunId || null,
        lastAutoRunStatus: doc?.lastAutoRunStatus || "",
    };
}

export const actorOf = (user) => ({
    id: user?._id || null,
    name: String(user?.fullName || user?.username || "Super Admin").slice(0, 120),
});

const intIn = (value, min, max) => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
};

/** Validates a (partial) settings update. Returns { set, errors }. */
export function validateSettingsInput(body = {}, current = {}) {
    const set = {};
    const errors = [];
    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

    if (has("policy")) {
        const input = body.policy || {};
        const currentPolicy = normalizePolicy(current.policy || {});
        const general = input.generalRetentionMonths === undefined
            ? currentPolicy.generalRetentionMonths
            : intIn(input.generalRetentionMonths, POLICY_LIMITS.general.min, POLICY_LIMITS.general.max);
        const documented = input.documentedRetentionMonths === undefined
            ? currentPolicy.documentedRetentionMonths
            : intIn(input.documentedRetentionMonths, POLICY_LIMITS.documented.min, POLICY_LIMITS.documented.max);
        if (general === null) errors.push(`Normal retention must be a whole number of months between ${POLICY_LIMITS.general.min} and ${POLICY_LIMITS.general.max}.`);
        if (documented === null) errors.push(`Documented retention must be a whole number of months between ${POLICY_LIMITS.documented.min} and ${POLICY_LIMITS.documented.max}.`);
        if (general !== null && documented !== null && documented < general) errors.push("Documented retention cannot be shorter than normal retention.");

        let keywords = currentPolicy.documentedExceptionKeywords;
        if (input.documentedExceptionKeywords !== undefined) {
            const normalized = normalizeKeywords(input.documentedExceptionKeywords);
            if (normalized.rejected.length) {
                errors.push(`Invalid exception test name(s): ${normalized.rejected.join(", ")} (4-40 letters/numbers, at most ${POLICY_LIMITS.keywords.maxCount}).`);
            }
            keywords = normalized.keywords;
        }
        if (!errors.length) {
            set.policy = {
                generalRetentionMonths: general,
                documentedRetentionMonths: documented,
                documentedExceptionKeywords: keywords,
            };
        }
    }

    if (has("autoCleanupEnabled")) {
        if (typeof body.autoCleanupEnabled !== "boolean") errors.push("autoCleanupEnabled must be true or false.");
        else set.autoCleanupEnabled = body.autoCleanupEnabled;
    }
    if (has("scheduleTime")) {
        if (!TIME_PATTERN.test(String(body.scheduleTime || ""))) errors.push("Schedule time must be HH:mm (24 hour).");
        else set.scheduleTime = String(body.scheduleTime);
    }
    if (has("timezone")) {
        if (!isValidTimezone(body.timezone)) errors.push("Unknown time zone.");
        else set.timezone = String(body.timezone);
    }
    if (has("autoCategories")) {
        const list = Array.isArray(body.autoCategories) ? [...new Set(body.autoCategories.map(String))] : [];
        const invalid = list.filter((key) => !AUTO_CATEGORY_KEYS.includes(key));
        if (invalid.length) errors.push(`Unknown categories: ${invalid.join(", ")}.`);
        else if (!list.length) errors.push("Select at least one category for auto cleanup.");
        else set.autoCategories = list;
    }
    if (has("autoIncludeOrphans")) {
        if (typeof body.autoIncludeOrphans !== "boolean") errors.push("autoIncludeOrphans must be true or false.");
        else set.autoIncludeOrphans = body.autoIncludeOrphans;
    }
    if (has("autoOrphanSweepWeekday")) {
        const value = intIn(body.autoOrphanSweepWeekday, -1, 6);
        if (value === null) errors.push("Leftover-check day must be -1 (every run) or 0-6 (Sunday-Saturday).");
        else set.autoOrphanSweepWeekday = value;
    }
    if (has("maxBookingsPerAutoRun")) {
        const value = intIn(body.maxBookingsPerAutoRun, 100, 500000);
        if (value === null) errors.push("Max bookings per auto run must be between 100 and 500000.");
        else set.maxBookingsPerAutoRun = value;
    }
    if (has("autoOptimizeAfterCleanup")) {
        if (typeof body.autoOptimizeAfterCleanup !== "boolean") errors.push("autoOptimizeAfterCleanup must be true or false.");
        else set.autoOptimizeAfterCleanup = body.autoOptimizeAfterCleanup;
    }
    if (has("deleteCloudinaryFiles")) {
        if (typeof body.deleteCloudinaryFiles !== "boolean") errors.push("deleteCloudinaryFiles must be true or false.");
        else set.deleteCloudinaryFiles = body.deleteCloudinaryFiles;
    }
    if (has("batchSize")) {
        const value = intIn(body.batchSize, 25, 1000);
        if (value === null) errors.push("Batch size must be between 25 and 1000.");
        else set.batchSize = value;
    }
    if (has("pauseBetweenBatchesMs")) {
        const value = intIn(body.pauseBetweenBatchesMs, 0, 5000);
        if (value === null) errors.push("Pause between batches must be between 0 and 5000 ms.");
        else set.pauseBetweenBatchesMs = value;
    }
    if (has("storageQuotaGB")) {
        if (body.storageQuotaGB === null || body.storageQuotaGB === "") set.storageQuotaGB = null;
        else {
            const value = Number(body.storageQuotaGB);
            if (!Number.isFinite(value) || value < 0.1 || value > 100000) errors.push("Storage limit must be between 0.1 and 100000 GB (or empty).");
            else set.storageQuotaGB = Math.round(value * 100) / 100;
        }
    }
    return { set, errors };
}

export async function updateSettings(body, actor) {
    const current = await getSettingsDoc();
    const { set, errors } = validateSettingsInput(body, current);
    if (errors.length) return { errors };

    if (set.autoCleanupEnabled === true && !current.autoCleanupEnabled) {
        // Safety: auto mode can only be switched on after the admin has seen at least one preview.
        const preview = await DataCleanupRun.exists({ type: "preview", status: "completed" });
        if (!preview) {
            return { errors: ["Run a preview at least once (and check the result) before switching auto cleanup on."] };
        }
        set.autoPausedReason = "";
    }
    if (set.autoCleanupEnabled === false) set.autoPausedReason = "";
    if (body?.resumeAuto === true && current.autoPausedReason) set.autoPausedReason = "";
    if (!Object.keys(set).length) return { errors: ["Nothing to save."] };

    set.updatedBy = actorOf(actor);
    const doc = await DataCleanupSetting.findOneAndUpdate({ key: "global" }, { $set: set }, { new: true }).lean();
    return { settings: publicSettings(doc) };
}

export async function pauseAutoMode(reason) {
    await DataCleanupSetting.updateOne({ key: "global" }, { $set: { autoPausedReason: String(reason || "Paused").slice(0, 500) } });
}
