import mongoose, { Schema } from "mongoose";

/*
 * Data Cleanup (retention) models.
 *
 * - DataCleanupSetting  : single settings document (policy + auto mode).
 * - DataCleanupRun      : one document per preview / cleanup / optimize job (audit + progress).
 * - DataCleanupManifest : one document per deleted booking (what was deleted and WHY).
 * - DataCleanupLock     : cross-process lock so only one job runs at a time.
 */

const RUN_RETENTION_SECONDS = 60 * 60 * 24 * 400; // run + manifest audit trail is kept ~13 months

const policySchema = new Schema(
    {
        // Floors (2 / 12 months) are enforced again in code on every run; these
        // min values only reject obviously wrong input early.
        generalRetentionMonths: { type: Number, default: 2, min: 2, max: 24 },
        documentedRetentionMonths: { type: Number, default: 12, min: 12, max: 120 },
        documentedExceptionKeywords: { type: [String], default: () => ["WIDAL"] },
    },
    { _id: false }
);

const actorSchema = new Schema(
    {
        id: { type: Schema.Types.ObjectId, default: null },
        name: { type: String, default: "" },
    },
    { _id: false }
);

const settingSchema = new Schema(
    {
        key: { type: String, default: "global", unique: true },
        policy: { type: policySchema, default: () => ({}) },

        // Auto mode is OFF until a Super Admin explicitly enables it.
        autoCleanupEnabled: { type: Boolean, default: false },
        autoPausedReason: { type: String, default: "" },
        scheduleTime: { type: String, default: "02:30" }, // HH:mm, 24h
        timezone: { type: String, default: "Asia/Kolkata" },
        autoCategories: { type: [String], default: () => ["bookings"] },
        autoIncludeOrphans: { type: Boolean, default: true },
        autoOrphanSweepWeekday: { type: Number, default: 0, min: -1, max: 6 }, // -1 = every run, 0 = Sunday
        maxBookingsPerAutoRun: { type: Number, default: 25000, min: 100, max: 500000 },
        autoOptimizeAfterCleanup: { type: Boolean, default: false },

        deleteCloudinaryFiles: { type: Boolean, default: true },
        batchSize: { type: Number, default: 250, min: 25, max: 1000 },
        pauseBetweenBatchesMs: { type: Number, default: 150, min: 0, max: 5000 },
        storageQuotaGB: { type: Number, default: null },

        updatedBy: { type: actorSchema, default: () => ({}) },
        lastAutoRunAt: { type: Date, default: null },
        lastAutoRunId: { type: Schema.Types.ObjectId, default: null },
        lastAutoRunStatus: { type: String, default: "" },
    },
    { timestamps: true }
);

const runSchema = new Schema(
    {
        type: { type: String, enum: ["preview", "cleanup", "optimize"], required: true },
        trigger: { type: String, enum: ["manual", "auto"], default: "manual" },
        status: {
            type: String,
            enum: ["running", "completed", "failed", "cancelled", "interrupted"],
            default: "running",
            index: true,
        },
        dryRun: { type: Boolean, default: false },
        requestedBy: { type: actorSchema, default: () => ({}) },

        scope: { type: Schema.Types.Mixed, default: {} },
        policy: { type: Schema.Types.Mixed, default: {} },
        cutoffs: { type: Schema.Types.Mixed, default: {} },
        limits: { type: Schema.Types.Mixed, default: {} },
        previewRunId: { type: Schema.Types.ObjectId, default: null },
        consumedByRunId: { type: Schema.Types.ObjectId, default: null },

        progress: { type: Schema.Types.Mixed, default: {} },
        summary: { type: Schema.Types.Mixed, default: {} },
        tenants: { type: [Schema.Types.Mixed], default: [] },
        orphans: { type: Schema.Types.Mixed, default: {} },
        cloudinary: { type: Schema.Types.Mixed, default: {} },
        verification: { type: Schema.Types.Mixed, default: {} },
        optimize: { type: Schema.Types.Mixed, default: {} },
        storageBefore: { type: Schema.Types.Mixed, default: null },
        storageAfter: { type: Schema.Types.Mixed, default: null },
        warnings: { type: [String], default: [] },
        errorLog: { type: [Schema.Types.Mixed], default: [] },

        cancelRequested: { type: Boolean, default: false },
        instanceId: { type: String, default: "" },
        heartbeatAt: { type: Date, default: null },
        startedAt: { type: Date, default: null },
        finishedAt: { type: Date, default: null },
        durationMs: { type: Number, default: 0 },
    },
    { timestamps: true, minimize: false }
);

runSchema.index({ createdAt: 1 }, { expireAfterSeconds: RUN_RETENTION_SECONDS });
runSchema.index({ type: 1, createdAt: -1 });

const manifestSchema = new Schema({
    runId: { type: Schema.Types.ObjectId, index: true },
    trigger: { type: String, default: "manual" },
    tenantId: { type: Schema.Types.ObjectId, default: null },
    bookingObjectId: { type: Schema.Types.ObjectId, default: null },
    bookingId: { type: String, default: "" },
    status: { type: String, default: "" },
    bookingCreatedAt: { type: Date, default: null },
    ageReference: { type: Date, default: null },
    retentionClass: { type: String, default: "" },
    reason: { type: String, default: "" },
    documentedTests: { type: [String], default: [] },
    categories: { type: [String], default: [] },
    cloudinaryPublicIds: { type: [String], default: [] }, // files NOT deleted (setting off / failed)
    deletedAt: { type: Date, default: Date.now },
});

manifestSchema.index({ deletedAt: 1 }, { expireAfterSeconds: RUN_RETENTION_SECONDS });
manifestSchema.index({ bookingId: 1 });
manifestSchema.index({ tenantId: 1, deletedAt: -1 });

const lockSchema = new Schema(
    {
        _id: { type: String },
        owner: { type: String, default: "" },
        runId: { type: Schema.Types.ObjectId, default: null },
        lockedUntil: { type: Date, default: null },
        acquiredAt: { type: Date, default: null },
    },
    { versionKey: false }
);

export const DataCleanupSetting =
    mongoose.models.DataCleanupSetting || mongoose.model("DataCleanupSetting", settingSchema);
export const DataCleanupRun =
    mongoose.models.DataCleanupRun || mongoose.model("DataCleanupRun", runSchema);
export const DataCleanupManifest =
    mongoose.models.DataCleanupManifest || mongoose.model("DataCleanupManifest", manifestSchema);
export const DataCleanupLock =
    mongoose.models.DataCleanupLock || mongoose.model("DataCleanupLock", lockSchema);
