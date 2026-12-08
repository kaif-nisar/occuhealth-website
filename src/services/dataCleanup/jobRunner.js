import os from "os";
import crypto from "crypto";
import mongoose from "mongoose";
import { DataCleanupLock, DataCleanupRun } from "../../models/dataCleanup.model.js";

/*
 * Runs cleanup / preview / optimize jobs in the background, one at a time
 * across ALL server instances (database lock with heartbeat). A job whose
 * server died is detected (no heartbeat) and marked "interrupted"; every
 * delete is idempotent, so the next run simply continues the work.
 */

const LOCK_ID = "data-cleanup";
const LOCK_TTL_MS = 3 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
const STALE_AFTER_MS = 2 * LOCK_TTL_MS;

export const INSTANCE_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString("hex")}`;

const activeJobs = new Map(); // runId hex -> { lockLost }

export class JobBusyError extends Error {
    constructor(message = "Another cleanup / optimize job is already running. Please wait for it to finish.") {
        super(message);
        this.name = "JobBusyError";
        this.statusCode = 409;
    }
}

async function acquireLock(runId) {
    const now = new Date();
    try {
        await DataCleanupLock.collection.findOneAndUpdate(
            { _id: LOCK_ID, $or: [{ lockedUntil: { $lt: now } }, { lockedUntil: null }] },
            { $set: { owner: INSTANCE_ID, runId, lockedUntil: new Date(now.getTime() + LOCK_TTL_MS), acquiredAt: now } },
            { upsert: true }
        );
        return true;
    } catch (error) {
        if (error?.code === 11000) return false; // held by someone else
        throw error;
    }
}

async function extendLock(runId) {
    const result = await DataCleanupLock.collection.updateOne(
        { _id: LOCK_ID, owner: INSTANCE_ID, runId },
        { $set: { lockedUntil: new Date(Date.now() + LOCK_TTL_MS) } }
    );
    return result.matchedCount === 1;
}

async function releaseLock(runId) {
    await DataCleanupLock.collection.deleteOne({ _id: LOCK_ID, owner: INSTANCE_ID, runId });
}

/** Marks runs whose server stopped sending heartbeats as "interrupted". */
export async function markStaleRuns() {
    const threshold = new Date(Date.now() - STALE_AFTER_MS);
    const ownIds = [...activeJobs.keys()].map((id) => new mongoose.Types.ObjectId(id));
    const result = await DataCleanupRun.updateMany(
        {
            status: "running",
            _id: { $nin: ownIds },
            $or: [{ heartbeatAt: { $lt: threshold } }, { heartbeatAt: null, createdAt: { $lt: threshold } }],
        },
        {
            $set: { status: "interrupted", finishedAt: new Date() },
            $push: { warnings: "The server stopped while this job was running. Nothing is lost: the next run continues the work." },
        }
    );
    return result.modifiedCount || 0;
}

export async function getActiveRun() {
    return DataCleanupRun.findOne({ status: "running" })
        .sort({ createdAt: -1 })
        .select("type trigger status dryRun progress startedAt heartbeatAt requestedBy cancelRequested scope")
        .lean();
}

export async function requestCancel(runId) {
    const result = await DataCleanupRun.updateOne({ _id: runId, status: "running" }, { $set: { cancelRequested: true } });
    return result.modifiedCount === 1;
}

/**
 * Starts a background job.
 *   definition = { type, trigger, dryRun, requestedBy, scope, policy, cutoffs, limits, previewRunId }
 *   prepare(runId)  -> optional async step run while holding the lock, before the run document
 *                      exists (e.g. consume a preview). Throwing aborts the start.
 *   execute(handle) -> async; handle = { runId, onProgress(patch), isCancelled() }.
 *                      Must resolve to { status, $set } describing the final state.
 *   onFinished(run) -> optional async hook after the run document is final (lock released).
 */
export async function startJob(definition, { prepare, execute, onFinished } = {}) {
    await markStaleRuns().catch(() => 0);
    const runId = new mongoose.Types.ObjectId();
    if (!(await acquireLock(runId))) throw new JobBusyError();

    let run;
    try {
        if (typeof prepare === "function") await prepare(runId);
        const now = new Date();
        run = await DataCleanupRun.create({
            _id: runId,
            type: definition.type,
            trigger: definition.trigger || "manual",
            status: "running",
            dryRun: Boolean(definition.dryRun),
            requestedBy: definition.requestedBy || {},
            scope: definition.scope || {},
            policy: definition.policy || {},
            cutoffs: definition.cutoffs || {},
            limits: definition.limits || {},
            previewRunId: definition.previewRunId || null,
            progress: { phase: "queued" },
            instanceId: INSTANCE_ID,
            startedAt: now,
            heartbeatAt: now,
        });
    } catch (error) {
        await releaseLock(runId).catch(() => {});
        throw error;
    }

    const state = { lockLost: false };
    activeJobs.set(String(runId), state);

    const heartbeat = setInterval(async () => {
        try {
            const ok = await extendLock(runId);
            if (!ok) state.lockLost = true;
            await DataCleanupRun.updateOne({ _id: runId }, { $set: { heartbeatAt: new Date() } });
        } catch {
            // a missed heartbeat is retried on the next tick
        }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    const handle = {
        runId,
        async onProgress(patch) {
            await DataCleanupRun.updateOne({ _id: runId }, { $set: { ...patch, heartbeatAt: new Date() } });
        },
        async isCancelled() {
            if (state.lockLost) return true;
            const doc = await DataCleanupRun.findById(runId).select("cancelRequested").lean();
            return Boolean(doc?.cancelRequested);
        },
    };

    setImmediate(async () => {
        const startedAt = run.startedAt.getTime();
        let final = { status: "failed", $set: {} };
        try {
            final = (await execute(handle)) || { status: "completed", $set: {} };
        } catch (error) {
            final = {
                status: "failed",
                $set: { errorLog: [{ scope: "job", message: error?.message || String(error), at: new Date() }] },
            };
        } finally {
            clearInterval(heartbeat);
            if (state.lockLost) {
                final.$set = { ...(final.$set || {}) };
                final.$set.warnings = [...(final.$set.warnings || []), "The job lost its lock (server too slow or clock problem) and stopped safely."];
            }
            const finishedAt = new Date();
            try {
                await DataCleanupRun.updateOne(
                    { _id: runId },
                    {
                        $set: {
                            ...(final.$set || {}),
                            status: final.status,
                            finishedAt,
                            durationMs: finishedAt.getTime() - startedAt,
                            heartbeatAt: finishedAt,
                        },
                    }
                );
            } catch (error) {
                console.error("[data-cleanup] could not save the final job state:", error?.message || error);
            }
            activeJobs.delete(String(runId));
            await releaseLock(runId).catch(() => {});
        }
        if (typeof onFinished === "function") {
            try {
                const doc = await DataCleanupRun.findById(runId).lean();
                await onFinished(doc);
            } catch (error) {
                console.error("[data-cleanup] post-job hook failed:", error?.message || error);
            }
        }
    });

    return run.toObject();
}
