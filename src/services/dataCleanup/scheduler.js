import mongoose from "mongoose";
import { markStaleRuns } from "./jobRunner.js";
import { runAutoCleanupIfDue } from "./service.js";
import { getSettingsDoc, publicSettings } from "./settings.js";

/*
 * Auto mode scheduler.
 *
 * Every minute each server instance checks whether today's scheduled time (in
 * the configured time zone) has passed and the auto cleanup has not run since.
 * Because the check repeats for a few hours after the scheduled time, a run that
 * was missed (server restarting, another job busy) is caught up automatically.
 * Only one instance can actually start it (job lock + atomic claim).
 */

const TICK_MS = 60 * 1000;
const STALE_CHECK_MS = 10 * 60 * 1000;
const CATCH_UP_WINDOW_MS = 6 * 60 * 60 * 1000;

let tickTimer = null;
let staleTimer = null;
let ticking = false;

function zonedParts(date, timezone) {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    }).formatToParts(date);
    const get = (type) => Number(parts.find((part) => part.type === type)?.value || 0);
    return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute"), second: get("second") };
}

function offsetMs(date, timezone) {
    const p = zonedParts(date, timezone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Converts a wall-clock time in `timezone` to a UTC Date. */
export function zonedTimeToUtc(year, month, day, hour, minute, timezone) {
    const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
    const first = offsetMs(new Date(guess), timezone);
    let time = guess - first;
    const second = offsetMs(new Date(time), timezone);
    if (second !== first) time = guess - second;
    return new Date(time);
}

function occurrenceOnDayOffset(now, scheduleTime, timezone, dayOffset) {
    const [hour, minute] = String(scheduleTime).split(":").map(Number);
    const today = zonedParts(now, timezone);
    const base = new Date(Date.UTC(today.year, today.month - 1, today.day + dayOffset));
    return zonedTimeToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), hour, minute, timezone);
}

export function latestOccurrence(now, scheduleTime, timezone) {
    const today = occurrenceOnDayOffset(now, scheduleTime, timezone, 0);
    return today.getTime() <= now.getTime() ? today : occurrenceOnDayOffset(now, scheduleTime, timezone, -1);
}

export function nextOccurrence(now, scheduleTime, timezone) {
    const today = occurrenceOnDayOffset(now, scheduleTime, timezone, 0);
    return today.getTime() > now.getTime() ? today : occurrenceOnDayOffset(now, scheduleTime, timezone, 1);
}

export function getScheduleInfo(settings, now = new Date()) {
    if (!settings?.autoCleanupEnabled) return { enabled: false, nextRunAt: null };
    return {
        enabled: true,
        paused: Boolean(settings.autoPausedReason),
        nextRunAt: settings.autoPausedReason ? null : nextOccurrence(now, settings.scheduleTime, settings.timezone),
        timezone: settings.timezone,
    };
}

async function tick() {
    if (ticking) return;
    ticking = true;
    try {
        if (mongoose.connection.readyState !== 1) return;
        const settings = publicSettings(await getSettingsDoc());
        if (!settings.autoCleanupEnabled || settings.autoPausedReason) return;
        const now = new Date();
        const occurrence = latestOccurrence(now, settings.scheduleTime, settings.timezone);
        if (now.getTime() - occurrence.getTime() > CATCH_UP_WINDOW_MS) return;
        if (settings.lastAutoRunAt && new Date(settings.lastAutoRunAt).getTime() >= occurrence.getTime()) return;
        const result = await runAutoCleanupIfDue({ now, occurrence });
        if (result.started) console.log(`[data-cleanup] auto cleanup started (run ${result.runId}).`);
    } catch (error) {
        console.error("[data-cleanup] auto cleanup check failed:", error?.message || error);
    } finally {
        ticking = false;
    }
}

export function startDataCleanupScheduler() {
    if (tickTimer) return;
    markStaleRuns().catch(() => {});
    tickTimer = setInterval(tick, TICK_MS);
    tickTimer.unref?.();
    staleTimer = setInterval(() => markStaleRuns().catch(() => {}), STALE_CHECK_MS);
    staleTimer.unref?.();
    setTimeout(tick, 15 * 1000).unref?.();
}

export function stopDataCleanupScheduler() {
    clearInterval(tickTimer);
    clearInterval(staleTimer);
    tickTimer = null;
    staleTimer = null;
}
