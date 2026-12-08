import mongoose from "mongoose";

/*
 * Data retention POLICY — pure functions only (no database access).
 *
 * Rules (as requested by the business):
 *  1. Every booking older than 2 months is deleted permanently, together with
 *     all of its data (report, results, PDF/customization, samples, ...).
 *  2. EXCEPTION: a booking that contains a DOCUMENTED test is kept (booking and
 *     all of its data) for 12 months, then deleted.
 *  3. A documented test whose name matches an exception keyword (default
 *     "WIDAL") does NOT earn the 12-month protection — such bookings follow
 *     rule 1. If the booking ALSO has any other documented test, rule 2 wins.
 *  4. A CANCELLED booking follows rule 1 even when it is documented.
 *  5. Safety: when a booked test cannot be identified (deleted from catalogue,
 *     broken reference) or documented report content cannot be attributed to a
 *     test, the booking is treated as documented (12 months). When in doubt we
 *     keep data longer — never shorter.
 *
 * Hard floors: no setting can make the engine delete anything younger than
 * 2 months, or a documented booking younger than 12 months.
 */

export const POLICY_LIMITS = Object.freeze({
    general: Object.freeze({ min: 2, max: 24, default: 2 }),
    documented: Object.freeze({ min: 12, max: 120, default: 12 }),
    keywords: Object.freeze({ minLength: 4, maxLength: 40, maxCount: 10 }),
});

export const DEFAULT_EXCEPTION_KEYWORDS = Object.freeze(["WIDAL"]);

export const RETENTION_CLASSES = Object.freeze({
    general: { label: "Normal booking (no documented test)", retention: "general" },
    cancelled: { label: "Cancelled booking", retention: "general" },
    documented_exception: { label: "Documented, but only WIDAL-type test(s)", retention: "general" },
    documented: { label: "Documented booking", retention: "documented" },
    uncertain: { label: "Tests could not be verified - kept like documented", retention: "documented" },
});

const KEYWORD_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} .()\-/]*$/u;
const CANCELLED_STATUS = /^\s*cancel+ed\s*$/i;
const HEX24 = /^[a-f0-9]{24}$/i;
const MIN_VALID_YEAR = 1990;
const MAX_VALID_YEAR = 2200;

const clampInt = (value, { min, max, default: fallback }) => {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
};

export const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function normalizeKeywords(input) {
    const list = Array.isArray(input)
        ? input
        : typeof input === "string"
            ? input.split(",")
            : [];
    const { minLength, maxLength, maxCount } = POLICY_LIMITS.keywords;
    const seen = new Set();
    const keywords = [];
    const rejected = [];

    for (const raw of list) {
        const keyword = String(raw ?? "").replace(/\s+/g, " ").trim();
        if (!keyword) continue;
        if (keyword.length < minLength || keyword.length > maxLength || !KEYWORD_PATTERN.test(keyword)) {
            rejected.push(keyword);
            continue;
        }
        const key = keyword.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        keywords.push(keyword.toUpperCase());
    }

    if (keywords.length > maxCount) {
        rejected.push(...keywords.splice(maxCount));
    }

    return { keywords, rejected };
}

/**
 * Normalises a policy and re-applies the hard floors. Always call this before
 * using a policy — even one read from the database.
 */
export function normalizePolicy(raw = {}) {
    const generalRetentionMonths = clampInt(raw.generalRetentionMonths, POLICY_LIMITS.general);
    let documentedRetentionMonths = clampInt(raw.documentedRetentionMonths, POLICY_LIMITS.documented);
    if (documentedRetentionMonths < generalRetentionMonths) {
        documentedRetentionMonths = generalRetentionMonths;
    }

    const keywordsInput = raw.documentedExceptionKeywords === undefined || raw.documentedExceptionKeywords === null
        ? DEFAULT_EXCEPTION_KEYWORDS
        : raw.documentedExceptionKeywords;
    const { keywords } = normalizeKeywords(keywordsInput);

    return {
        generalRetentionMonths,
        documentedRetentionMonths,
        documentedExceptionKeywords: keywords,
    };
}

/**
 * Returns a function telling whether a test name matches an exception keyword.
 * Matching is case-insensitive and on whole words: "WIDAL", "Widal Test",
 * "S.Typhi (WIDAL)" match; "WIDALX" does not.
 */
export function buildExceptionMatcher(keywords = []) {
    const patterns = keywords
        .map((keyword) => String(keyword || "").trim())
        .filter(Boolean)
        .map((keyword) => {
            const body = keyword.split(/\s+/).map(escapeRegex).join("\\s+");
            return new RegExp(`(?:^|[^\\p{L}\\p{N}])${body}(?:$|[^\\p{L}\\p{N}])`, "iu");
        });

    return (name) => {
        const text = String(name ?? "").trim();
        if (!text || patterns.length === 0) return false;
        return patterns.some((pattern) => pattern.test(text));
    };
}

const daysInUtcMonth = (year, monthIndex) => new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

/** Calendar-month arithmetic that never overflows (Apr 30 - 2 months = Feb 28/29, not Mar 2). */
export function shiftCalendarMonths(date, months) {
    const source = new Date(date.getTime());
    const day = source.getUTCDate();
    const target = new Date(source.getTime());
    target.setUTCDate(1);
    target.setUTCMonth(target.getUTCMonth() + months);
    target.setUTCDate(Math.min(day, daysInUtcMonth(target.getUTCFullYear(), target.getUTCMonth())));
    return target;
}

export const subtractCalendarMonths = (date, months) => shiftCalendarMonths(date, -Math.abs(months));
export const addCalendarMonths = (date, months) => shiftCalendarMonths(date, Math.abs(months));

export function computeCutoffs(policyInput, now = new Date()) {
    const policy = normalizePolicy(policyInput);
    const generalMonths = Math.max(policy.generalRetentionMonths, POLICY_LIMITS.general.min);
    const documentedMonths = Math.max(policy.documentedRetentionMonths, POLICY_LIMITS.documented.min);
    return {
        now: new Date(now.getTime()),
        generalCutoff: subtractCalendarMonths(now, generalMonths),
        documentedCutoff: subtractCalendarMonths(now, documentedMonths),
    };
}

/**
 * Cutoffs frozen in a preview may be reused by the cleanup that follows it, but
 * they can never be more aggressive than the floors measured right now.
 */
export function clampCutoffsToFloors(cutoffs, now = new Date()) {
    const floorGeneral = subtractCalendarMonths(now, POLICY_LIMITS.general.min);
    const floorDocumented = subtractCalendarMonths(now, POLICY_LIMITS.documented.min);
    const generalCutoff = new Date(Math.min(new Date(cutoffs.generalCutoff).getTime(), floorGeneral.getTime()));
    const documentedCutoff = new Date(Math.min(
        new Date(cutoffs.documentedCutoff).getTime(),
        floorDocumented.getTime(),
        generalCutoff.getTime()
    ));
    return { now: new Date(now.getTime()), generalCutoff, documentedCutoff };
}

export function toValidDate(value) {
    if (value === null || value === undefined || value === "") return null;
    const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    const year = date.getUTCFullYear();
    if (year < MIN_VALID_YEAR || year > MAX_VALID_YEAR) return null;
    return date;
}

export function objectIdToDate(id) {
    if (!id) return null;
    try {
        if (id instanceof mongoose.Types.ObjectId) return id.getTimestamp();
        const text = String(id);
        if (HEX24.test(text)) return new mongoose.Types.ObjectId(text).getTimestamp();
    } catch {
        return null;
    }
    return null;
}

export const objectIdFromDate = (date) =>
    mongoose.Types.ObjectId.createFromTime(Math.floor(new Date(date).getTime() / 1000));

const readPath = (doc, path) => path.split(".").reduce((acc, key) => (acc == null ? acc : acc[key]), doc);

/**
 * The "age" of a record is taken from its NEWEST timestamp, so a record is
 * never considered older than any of its dates says it is.
 * Returns null when no valid timestamp exists (such records are never deleted).
 */
export function getAgeReference(doc, dateFields = ["createdAt"]) {
    if (!doc) return null;
    const candidates = dateFields.map((field) => toValidDate(readPath(doc, field)));
    candidates.push(objectIdToDate(doc._id));
    const valid = candidates.filter(Boolean);
    if (!valid.length) return null;
    return new Date(Math.max(...valid.map((date) => date.getTime())));
}

export const BOOKING_AGE_FIELDS = Object.freeze(["createdAt", "date"]);

export const getBookingAgeReference = (booking) => getAgeReference(booking, BOOKING_AGE_FIELDS);

export const isCancelledStatus = (status) => CANCELLED_STATUS.test(String(status ?? ""));

export const isTruthyFlag = (value) => value === true || value === "true" || value === 1;

const uniqueNames = (entries) => [...new Set(entries.map((entry) => entry.name).filter(Boolean))];

/**
 * Decides the retention class of ONE booking from the evidence collected for it.
 *
 * evidence = {
 *   cancelled: boolean,
 *   tests: [{ name, documented: boolean, exception: boolean }], // resolved booked tests
 *   unresolved: number,                // booked references that could not be identified
 *   rows: [{ attribution: "regular" | "exception" | "unknown", name }], // documented report rows
 *   reportFlag: boolean,               // report.isdocumented
 *   customizationFlag: boolean,        // saved PDF says documented
 * }
 */
export function decideRetention(evidence = {}) {
    const tests = Array.isArray(evidence.tests) ? evidence.tests : [];
    const rows = Array.isArray(evidence.rows) ? evidence.rows : [];
    const unresolved = Number(evidence.unresolved) || 0;

    const documentedTests = tests.filter((test) => test.documented);
    const regularDocumented = documentedTests.filter((test) => !test.exception);
    const exceptionDocumented = documentedTests.filter((test) => test.exception);
    const regularRows = rows.filter((row) => row.attribution === "regular");
    const exceptionRows = rows.filter((row) => row.attribution === "exception");
    const unknownRows = rows.filter((row) => row.attribution === "unknown");

    const result = (cls, reason) => ({
        cls,
        retention: RETENTION_CLASSES[cls].retention,
        reason,
        documentedTests: uniqueNames(documentedTests),
        exceptionTests: uniqueNames(exceptionDocumented),
    });

    if (evidence.cancelled) {
        return result("cancelled", "Booking is cancelled (cancelled bookings follow the normal retention even if documented).");
    }

    if (regularDocumented.length) {
        return result("documented", `Contains documented test: ${uniqueNames(regularDocumented).join(", ")}.`);
    }

    if (regularRows.length) {
        const names = uniqueNames(regularRows);
        return result("documented", `Report contains documented content${names.length ? ` for: ${names.join(", ")}` : ""}.`);
    }

    if (unresolved > 0) {
        return result("uncertain", `${unresolved} booked item(s) could not be identified in the test catalogue, so the booking is kept like a documented booking for safety.`);
    }

    const contentFlagWithoutRows = (evidence.reportFlag || evidence.customizationFlag) && rows.length === 0;
    if ((unknownRows.length || contentFlagWithoutRows) && exceptionDocumented.length === 0) {
        return result("uncertain", "Report has documented content whose test could not be identified, so the booking is kept like a documented booking for safety.");
    }

    if (exceptionDocumented.length || exceptionRows.length) {
        const names = uniqueNames([...exceptionDocumented, ...exceptionRows]);
        return result("documented_exception", `Only documented test(s) are exception test(s)${names.length ? `: ${names.join(", ")}` : ""}, so normal retention applies.`);
    }

    return result("general", "No documented test in this booking.");
}

export function cutoffForRetention(retention, cutoffs) {
    return retention === "documented" ? cutoffs.documentedCutoff : cutoffs.generalCutoff;
}

export function isEligible(ageReference, retention, cutoffs) {
    if (!ageReference) return false;
    return ageReference.getTime() < new Date(cutoffForRetention(retention, cutoffs)).getTime();
}

export function eligibleFrom(ageReference, retention, policyInput) {
    if (!ageReference) return null;
    const policy = normalizePolicy(policyInput);
    const months = retention === "documented" ? policy.documentedRetentionMonths : policy.generalRetentionMonths;
    return addCalendarMonths(ageReference, months);
}

/**
 * Database-level guard used for the final booking delete (and checked BEFORE any
 * related data is touched): the booking must belong to the tenant, and every
 * timestamp (createdAt, booking date, ObjectId time) must be older than the cutoff.
 * This mirrors getBookingAgeReference exactly, so app-side and DB-side decisions agree.
 */
export function bookingGuardFilter(tenantId, bookingObjectIds, cutoff) {
    const cutoffDate = new Date(cutoff);
    return {
        _id: { $in: bookingObjectIds, $lt: objectIdFromDate(cutoffDate) },
        tenantId,
        $and: [
            { $or: [{ createdAt: { $lt: cutoffDate } }, { createdAt: null }] },
            { $or: [{ date: { $lt: cutoffDate } }, { date: null }] },
        ],
    };
}

/** Same idea for leftover (orphan) records: all of their timestamps must be older than the cutoff. */
export function ageGuardFilter(dateFields, cutoff) {
    const cutoffDate = new Date(cutoff);
    return {
        _id: { $lt: objectIdFromDate(cutoffDate) },
        $and: dateFields.map((field) => ({ $or: [{ [field]: { $lt: cutoffDate } }, { [field]: null }] })),
    };
}
