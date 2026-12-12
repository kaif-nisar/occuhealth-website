/**
 * One-time repair of reports created by BULK BOOKING before the 11-Dec-2026 fix.
 *
 * What was wrong (see buildBulkBookingTimeline in src/controllers/bulkBooking.controller.js):
 *   The production server runs in US Eastern time (America/New_York), and the old bulk code
 *   built and formatted dates in the server's zone. Two generations of bad data exist:
 *
 *   Gen A (bulk code until 21-Oct-2026)
 *     - report.collectedOn/receivedOn/reportedOn are JS Date strings,
 *       e.g. "Tue Oct 13 2026 11:44:00 GMT-0400 (Eastern Daylight Time)" — the PREVIOUS day.
 *     - The sheet had no date column: the real registration moment is the upload,
 *       i.e. the report's createdAt (IST day) with the HH:mm stored in `time`.
 *
 *   Gen B (bulk code 21-Oct-2026 .. 11-Dec-2026)
 *     - booking.date = new Date(y, m, d, hh, mm) evaluated in New York time,
 *       so in IST every booking from 13:30 onwards shows the NEXT day.
 *     - report.date was then rebuilt from booking.date.toISOString() (the UTC day), which adds
 *       one more day for evening bookings (>= 19:00/20:00 New York = next UTC day).
 *     - The intended IST wall clock is recovered by reading the BOOKING's instant back in
 *       New York time (the report's copy may carry the extra day).
 *
 *   Both: "Reported on" = registration + 45 min (later than the moment the report was made),
 *   no registeredOn, and an empty QR code (ReferenceError on `req` in the old code).
 *
 * What it changes for every detected report (same rules as the fixed bulk code):
 *   - Registered = intended IST date/time, never later than when the report was generated.
 *   - Collected / Received / Reported = +5 / +10 / +30 min, each capped at that same moment.
 *   - report:        date, time, registeredOn, collectedOn, receivedOn, reportedOn
 *   - booking:       date (IST calendar day at UTC midnight, like a manual booking), time
 *                    — only if the booking was not edited since the upload
 *   - customization: the four header times, and the empty QR image in the footer.
 * Signatures are NOT touched: the reports keep exactly the signatures they were issued with.
 *
 * Usage (from the project root, uses MONGODB_URI from .env):
 *   node scripts/repair-bulk-report-dates.js                  # DRY RUN: shows what would change, writes nothing
 *   node scripts/repair-bulk-report-dates.js --apply          # backs up originals to a DB collection, then fixes
 *   node scripts/repair-bulk-report-dates.js --restore <backup_collection>   # puts the originals back
 *   node scripts/repair-bulk-report-dates.js --apply --backup <backup_collection>   # resume a stopped run into the same backup
 *   Option: --origin https://occuhealth.in   (site used in the QR link; default https://occuhealth.in)
 *
 * Safe to run again: a repaired report has registeredOn and is no longer detected. Network errors
 * are retried; if a run still stops, resume it with --backup so one --restore undoes everything.
 */
import "dotenv/config";
import mongoose from "mongoose";
import qr from "qrcode";

/* ----------------------------- arguments ----------------------------- */
const args = process.argv.slice(2);
const argValue = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
};
const APPLY = args.includes("--apply");
const RESTORE_COLLECTION = argValue("--restore");
const CONTINUE_BACKUP = argValue("--backup");
const ORIGIN = String(argValue("--origin") || "https://occuhealth.in").replace(/\/+$/, "");
const BATCH_SIZE = 50;
const MAX_ATTEMPTS = 6;

/* ----------------------------- network retries ----------------------------- */
const isTransientError = (err) =>
    /ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EAI_AGAIN|socket|timed out|MongoNetwork|MongoServerSelection|PoolCleared|connection/i
        .test(`${err?.name} ${err?.code} ${err?.message}`) ||
    Boolean(err?.errorLabelSet?.has?.("RetryableWriteError") || err?.errorLabelSet?.has?.("ResetPool"));

/** Every write below is idempotent (filters on the old values / fixed _ids), so a retry is safe. */
const withRetry = async (label, fn) => {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (!isTransientError(err) || attempt >= MAX_ATTEMPTS) throw err;
            const waitMs = attempt * 5000;
            console.log(`\n  ${label}: network error (${err.code || err.name}), retry ${attempt}/${MAX_ATTEMPTS - 1} in ${waitMs / 1000}s`);
            await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
    }
};

/** insertMany with fixed _ids: a retry after a half-acknowledged insert only skips the duplicates. */
const insertBackups = async (coll, docs) => {
    try {
        await coll.insertMany(docs, { ordered: false });
    } catch (err) {
        const writeErrors = err?.writeErrors ? [].concat(err.writeErrors) : [];
        if (writeErrors.length && writeErrors.every((e) => (e.code ?? e.err?.code) === 11000)) return;
        throw err;
    }
};

/* ----------------------------- time helpers ----------------------------- */
const OLD_SERVER_TIME_ZONE = "America/New_York"; // proven by the "GMT-0400 (Eastern Daylight Time)" strings
const IST_OFFSET_MS = 330 * 60 * 1000;
const MINUTE = 60 * 1000;
const CLOCK_SKEW_MS = 10 * MINUTE;
const pad2 = (n) => String(n).padStart(2, "0");

// "Wall" = a Date whose UTC fields hold the IST wall clock (read only with getUTC*).
const wallFromParts = (y, mo, d, h = 0, mi = 0) => new Date(Date.UTC(y, mo - 1, d, h, mi));
const truncMinute = (wall) => new Date(Math.floor(wall.getTime() / MINUTE) * MINUTE);
const istWallOf = (instant) => truncMinute(new Date(instant.getTime() + IST_OFFSET_MS));

const zonedWallOf = (instant, timeZone) => {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(instant);
    const get = (t) => Number(parts.find((p) => p.type === t).value);
    return wallFromParts(get("year"), get("month"), get("day"), get("hour") % 24, get("minute"));
};

const wallIso = (w) => `${w.getUTCFullYear()}-${pad2(w.getUTCMonth() + 1)}-${pad2(w.getUTCDate())}T${pad2(w.getUTCHours())}:${pad2(w.getUTCMinutes())}`;
const wallHm = (w) => `${pad2(w.getUTCHours())}:${pad2(w.getUTCMinutes())}`;
// Same markup as formatDateTime() of the report pages / the fixed bulk controller.
const wallHeader = (w) => {
    const h = w.getUTCHours();
    return `${pad2(w.getUTCDate())}-${pad2(w.getUTCMonth() + 1)}-${w.getUTCFullYear()} <span>${pad2(h % 12 || 12)}:${pad2(w.getUTCMinutes())} ${h >= 12 ? "PM" : "AM"}</span>`;
};
const addMinutes = (w, m) => new Date(w.getTime() + m * MINUTE);
const minWall = (a, b) => (a.getTime() <= b.getTime() ? a : b);

/** Same timeline rules as buildBulkBookingTimeline: +5/+10/+30, nothing after `generatedWall`. */
const buildTimeline = (intendedWall, generatedWall) => {
    const ahead = intendedWall.getTime() - generatedWall.getTime();
    const registered = ahead > 0 ? generatedWall : intendedWall;
    const collected = minWall(addMinutes(registered, 5), generatedWall);
    const received = minWall(addMinutes(collected, 10), generatedWall);
    const reported = minWall(addMinutes(received, 30), generatedWall);
    return {
        futureCapped: ahead > CLOCK_SKEW_MS,
        bookingDate: new Date(Date.UTC(registered.getUTCFullYear(), registered.getUTCMonth(), registered.getUTCDate())),
        bookingTime: wallHm(registered),
        registered, collected, received, reported,
    };
};

/* ----------------------------- detection ----------------------------- */
const ZONELESS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const HHMM = /^(\d{2}):(\d{2})$/;

/** => { gen, intendedWall } or null when the report is not an untouched old bulk report. */
const detectOldBulkReport = (r) => {
    const collectedOn = String(r.collectedOn || "");
    const time = String(r.time || "");

    // Gen A: server wrote Date objects into the String field.
    if (/GMT[+-]\d{4}/.test(collectedOn) && HHMM.test(time) && r.createdAt instanceof Date && r.signOff) {
        const created = istWallOf(r.createdAt);
        const [, hh, mm] = time.match(HHMM);
        let intended = wallFromParts(created.getUTCFullYear(), created.getUTCMonth() + 1, created.getUTCDate(), +hh, +mm);
        // The time was taken at file preview, before the upload: never after createdAt.
        if (intended.getTime() > created.getTime() + CLOCK_SKEW_MS) intended = addMinutes(intended, -24 * 60);
        return { gen: "A", intendedWall: intended };
    }

    // Gen B: date built in New York local time; collectedOn = that wall clock + 5 min.
    if (r.date instanceof Date && ZONELESS.test(collectedOn) && HHMM.test(time) && r.signOff) {
        const wall = zonedWallOf(r.date, OLD_SERVER_TIME_ZONE);
        if (wallHm(wall) === time && wallIso(addMinutes(wall, 5)) === collectedOn) {
            return { gen: "B", intendedWall: wall };
        }
    }
    return null;
};

/** True when the booking still holds exactly what the old bulk upload wrote (never edited since). */
const bookingStillAsBulkWrote = (gen, booking, report) => {
    if (!(booking?.date instanceof Date) || String(booking.time) !== String(report.time)) return false;
    if (gen === "A") return report.date instanceof Date && booking.date.getTime() === report.date.getTime();
    return wallHm(zonedWallOf(booking.date, OLD_SERVER_TIME_ZONE)) === String(booking.time);
};

/**
 * A booking already in the repaired form (IST day at UTC midnight + "HH:mm"), e.g. written by an
 * earlier run that stopped before its report write. => its IST wall clock, or null.
 */
const repairedBookingWall = (booking) => {
    const m = String(booking?.time || "").match(HHMM);
    const d = booking?.date;
    if (!m || !(d instanceof Date) || d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds() || d.getUTCMilliseconds()) return null;
    return wallFromParts(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), +m[1], +m[2]);
};

/* ----------------------------- markup ----------------------------- */
const HEADER_LABELS = [
    ["Registered on:", "registered"],
    ["Collected on:", "collected"],
    ["Received on:", "received"],
    ["Reported on:", "reported"],
];

const isLegacyBulkHeader = (h) =>
    h.includes("Registered on:") && h.includes("time-div") && !h.includes("data-field=") && !/\boh5-header-card\b/.test(h);

/** Rewrites the four time-div values of the old bulk header; null if the markup is not as expected. */
const rewriteLegacyHeader = (header, timeline) => {
    let out = header;
    for (const [label, key] of HEADER_LABELS) {
        const re = new RegExp(`(<div class="registeration-tag2">\\s*${label}\\s*</div>\\s*<div class="time-div">)[\\s\\S]*?(</div>)`, "g");
        const matches = out.match(re);
        if (!matches || matches.length !== 1) return null;
        out = out.replace(re, `$1${wallHeader(timeline[key])}$2`);
    }
    return out;
};

const QR_IMG_RE = /<img\b[^>]*\bid="qrimg"[^>]*>/g;

/**
 * Puts the QR image into the footer's empty <img id="qrimg">. Everything else in the
 * footer (signatures included) stays byte-for-byte the same.
 * => { footer, status: "filled" | "already-has-qr" | "unrecognized" }
 */
const fillFooterQr = (footer, qrDataUrl) => {
    const tags = footer.match(QR_IMG_RE);
    if (!tags || tags.length !== 1) return { footer, status: "unrecognized" };
    const tag = tags[0];
    const src = (tag.match(/\bsrc="([^"]*)"/) || [])[1];
    if (src) return { footer, status: "already-has-qr" };
    const newTag = /\bsrc="[^"]*"/.test(tag)
        ? tag.replace(/\bsrc="[^"]*"/, `src="${qrDataUrl}"`)
        : tag.replace(/^<img\b/, `<img src="${qrDataUrl}"`);
    return { footer: footer.replace(tag, newTag), status: "filled" };
};

/* ----------------------------- backup / restore ----------------------------- */
const pickBefore = (doc, fields) => {
    const before = {};
    const missing = [];
    for (const f of fields) {
        if (Object.prototype.hasOwnProperty.call(doc, f)) before[f] = doc[f];
        else missing.push(f);
    }
    return { before, missing };
};

const restore = async (db, collectionName) => {
    const backup = db.collection(collectionName);
    const total = await backup.countDocuments();
    if (!total) throw new Error(`Backup collection '${collectionName}' is empty or does not exist.`);
    console.log(`Restoring ${total} documents from ${collectionName} ...`);
    // Only the OLDEST entry per document is used: it holds the true original values
    // (a resumed run may have backed up a document a second time). Sorted on small projections only.
    const index = await backup.aggregate([
        { $project: { coll: 1, docId: 1, savedAt: 1 } },
        { $sort: { savedAt: 1, _id: 1 } },
    ], { allowDiskUse: true }).toArray();
    const seen = new Set();
    const firstIds = [];
    for (const e of index) {
        const key = `${e.coll}|${e.docId}`;
        if (!seen.has(key)) { seen.add(key); firstIds.push(e._id); }
    }

    let restored = 0;
    for (let i = 0; i < firstIds.length; i += 100) {
        const entries = await withRetry("restore read", () => backup.find({ _id: { $in: firstIds.slice(i, i + 100) } }).toArray());
        const ops = { reports: [], testbookings: [], customizations: [] };
        for (const b of entries) {
            const update = {};
            if (Object.keys(b.before || {}).length) update.$set = b.before;
            if ((b.missing || []).length) update.$unset = Object.fromEntries(b.missing.map((f) => [f, ""]));
            if (Object.keys(update).length) ops[b.coll].push({ updateOne: { filter: { _id: b.docId }, update } });
        }
        for (const [coll, list] of Object.entries(ops)) {
            if (list.length) restored += (await withRetry(`restore ${coll}`, () => db.collection(coll).bulkWrite(list, { ordered: false }))).modifiedCount;
        }
    }
    console.log(`Restore finished. Documents changed back: ${restored}`);
};

/* ----------------------------- main ----------------------------- */
const REPORT_FIELDS = ["date", "time", "registeredOn", "collectedOn", "receivedOn", "reportedOn"];
const BOOKING_FIELDS = ["date", "time"];
const CUSTOMIZATION_FIELDS = ["header", "footer"];
const NO_REGISTERED_ON = { $or: [{ registeredOn: { $exists: false } }, { registeredOn: null }, { registeredOn: "" }] };

const main = async () => {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set (.env).");
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
    const db = mongoose.connection.db;
    console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name}`);

    if (RESTORE_COLLECTION) {
        await restore(db, RESTORE_COLLECTION);
        return;
    }

    console.log(APPLY ? "MODE: APPLY (changes will be written)" : "MODE: DRY RUN (nothing will be written)");
    console.log(`QR link origin: ${ORIGIN}`);

    const reportsColl = db.collection("reports");
    const bookingsColl = db.collection("testbookings");
    const customColl = db.collection("customizations");

    // 1. Detect old bulk reports (only those never repaired: no registeredOn).
    const candidates = [];
    const cursor = reportsColl.find(NO_REGISTERED_ON, {
        projection: { bookingId: 1, tenantId: 1, date: 1, time: 1, collectedOn: 1, receivedOn: 1, reportedOn: 1, registeredOn: 1, createdAt: 1, signOff: 1 },
    });
    for await (const r of cursor) {
        const hit = detectOldBulkReport(r);
        if (hit) candidates.push({ report: r, ...hit });
    }

    const stats = {
        detected: candidates.length, genA: 0, genB: 0,
        shownDayWasLater: 0, shownDayWasEarlier: 0, shownDaySame: 0,
        reportExtraDayFixed: 0, futureCapped: 0,
        reportsUpdated: 0, bookingsUpdated: 0, bookingsAlreadyFixed: 0, bookingsSkippedEdited: 0, bookingsMissing: 0,
        customizations: 0, headerRewritten: 0, headerAlreadyFixed: 0, headerUnrecognized: 0,
        qrFilled: 0, qrAlreadyPresent: 0, footerUnrecognized: 0, noCustomization: 0,
    };
    const perTenant = {};
    const samples = [];
    const unrecognized = [];
    candidates.forEach((c) => {
        stats[c.gen === "A" ? "genA" : "genB"]++;
        perTenant[String(c.report.tenantId)] = (perTenant[String(c.report.tenantId)] || 0) + 1;
    });
    console.log(`Detected ${candidates.length} old bulk reports (Gen A: ${stats.genA}, Gen B: ${stats.genB}).`);

    // --backup <name> continues an earlier run's backup, so one --restore undoes everything.
    const backupName = CONTINUE_BACKUP || `backup_bulk_report_dates_${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
    if (CONTINUE_BACKUP && !/^backup_bulk_report_dates_\d{14}$/.test(CONTINUE_BACKUP)) throw new Error(`--backup must name a backup_bulk_report_dates_<timestamp> collection.`);
    const backupColl = APPLY ? db.collection(backupName) : null;
    if (APPLY && candidates.length) {
        const existing = CONTINUE_BACKUP ? await backupColl.countDocuments() : 0;
        console.log(`Backup collection: ${backupName}${CONTINUE_BACKUP ? ` (continuing, ${existing} entries already in it)` : ""}`);
    }

    // 2. Process in batches: backup first, then write.
    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const reportIds = batch.map((c) => c.report._id);
        const bookingKeys = batch.map((c) => ({ tenantId: c.report.tenantId, bookingId: c.report.bookingId }));

        const [bookingDocs, customDocs] = await withRetry("read batch", () => Promise.all([
            bookingsColl.find({ $or: bookingKeys }, { projection: { tenantId: 1, bookingId: 1, date: 1, time: 1 } }).toArray(),
            customColl.find(
                { format: { $ne: "bookingAttachments" }, $or: [{ reportId: { $in: reportIds } }, ...bookingKeys] },
                { projection: { tenantId: 1, reportId: 1, bookingId: 1, header: 1, footer: 1 } }
            ).toArray(),
        ]));
        const bookingByKey = new Map(bookingDocs.map((b) => [`${b.tenantId}|${b.bookingId}`, b]));

        const backups = [];
        const reportOps = [];
        const bookingOps = [];
        const customOps = [];

        for (const c of batch) {
            const r = c.report;
            const b = bookingByKey.get(`${r.tenantId}|${r.bookingId}`);
            const bookingUntouched = bookingStillAsBulkWrote(c.gen, b, r);
            const bookingRepaired = !bookingUntouched ? repairedBookingWall(b) : null;
            // Gen B: the booking holds the true value; the report's date may carry an extra day.
            const intendedWall = c.gen !== "B" ? c.intendedWall
                : bookingUntouched ? zonedWallOf(b.date, OLD_SERVER_TIME_ZONE)
                : bookingRepaired || c.intendedWall;
            const extraDay = intendedWall.getTime() !== c.intendedWall.getTime();
            if (extraDay) stats.reportExtraDayFixed++;

            const generatedWall = istWallOf(r.createdAt || new Date());
            const t = buildTimeline(intendedWall, generatedWall);
            if (t.futureCapped) stats.futureCapped++;

            // What day did the report show before (its date read in IST)?
            if (r.date instanceof Date) {
                const oldDay = wallIso(istWallOf(r.date)).slice(0, 10);
                const newDay = wallIso(t.registered).slice(0, 10);
                stats[oldDay > newDay ? "shownDayWasLater" : oldDay < newDay ? "shownDayWasEarlier" : "shownDaySame"]++;
            }

            // report (the filter re-checks registeredOn so a report repaired meanwhile is never overwritten)
            const reportSet = {
                date: t.bookingDate, time: t.bookingTime,
                registeredOn: wallIso(t.registered), collectedOn: wallIso(t.collected),
                receivedOn: wallIso(t.received), reportedOn: wallIso(t.reported),
            };
            stats.reportsUpdated++;
            backups.push({ coll: "reports", docId: r._id, ...pickBefore(r, REPORT_FIELDS) });
            reportOps.push({ updateOne: { filter: { _id: r._id, ...NO_REGISTERED_ON }, update: { $set: reportSet } } });

            // booking — only if it still holds exactly what the bulk upload wrote
            if (!b) stats.bookingsMissing++;
            else if (bookingRepaired && b.date.getTime() === t.bookingDate.getTime() && b.time === t.bookingTime) stats.bookingsAlreadyFixed++;
            else if (!bookingUntouched) stats.bookingsSkippedEdited++;
            else {
                stats.bookingsUpdated++;
                backups.push({ coll: "testbookings", docId: b._id, ...pickBefore(b, BOOKING_FIELDS) });
                bookingOps.push({ updateOne: { filter: { _id: b._id, date: b.date, time: b.time }, update: { $set: { date: t.bookingDate, time: t.bookingTime } } } });
            }

            // customization (PDF snapshot): header times + QR only
            const docs = customDocs.filter((d) =>
                String(d.tenantId) === String(r.tenantId) &&
                (String(d.reportId) === String(r._id) || String(d.bookingId) === String(r.bookingId)));
            if (!docs.length) stats.noCustomization++;

            let qrDataUrl = null;
            for (const d of docs) {
                stats.customizations++;
                const set = {};
                const header = String(d.header || "");
                const footer = String(d.footer || "");

                if (isLegacyBulkHeader(header)) {
                    const rewritten = rewriteLegacyHeader(header, t);
                    if (rewritten === header) stats.headerAlreadyFixed++;
                    else if (rewritten) { set.header = rewritten; stats.headerRewritten++; }
                    else { stats.headerUnrecognized++; unrecognized.push(`${r.bookingId}: header`); }
                } else { stats.headerUnrecognized++; unrecognized.push(`${r.bookingId}: header`); }

                if (!qrDataUrl) {
                    // Same link and options as the manual report page (setupSession + /generate-qr).
                    const qrUrl = new URL("/pages/pages/download_reports.html", ORIGIN);
                    qrUrl.searchParams.set("value", String(r._id));
                    qrUrl.searchParams.set("id", String(r.tenantId));
                    qrDataUrl = await qr.toDataURL(qrUrl.toString(), { margin: 2 });
                }
                const qrResult = fillFooterQr(footer, qrDataUrl);
                if (qrResult.status === "filled") { set.footer = qrResult.footer; stats.qrFilled++; }
                else if (qrResult.status === "already-has-qr") stats.qrAlreadyPresent++;
                else { stats.footerUnrecognized++; unrecognized.push(`${r.bookingId}: footer`); }

                if (Object.keys(set).length) {
                    backups.push({ coll: "customizations", docId: d._id, ...pickBefore(d, Object.keys(set)) });
                    customOps.push({ updateOne: { filter: { _id: d._id }, update: { $set: set } } });
                }
            }

            const kind = c.gen === "A" ? "A" : extraDay ? "B (report had extra day)" : "B";
            if (samples.filter((s) => s.kind === kind).length < 2) {
                samples.push({
                    kind, bookingId: r.bookingId, reportCreatedIST: wallIso(generatedWall),
                    bookingBefore: b ? { date: b.date?.toISOString(), time: b.time } : null,
                    reportBefore: { date: r.date?.toISOString(), time: r.time, collectedOn: r.collectedOn, reportedOn: r.reportedOn },
                    after: {
                        date: t.bookingDate.toISOString().slice(0, 10), time: reportSet.time,
                        registeredOn: reportSet.registeredOn, collectedOn: reportSet.collectedOn,
                        receivedOn: reportSet.receivedOn, reportedOn: reportSet.reportedOn,
                        header: wallHeader(t.registered),
                    },
                });
            }
        }

        if (APPLY) {
            // Backup first. The report goes last: its registeredOn marks the record as done, so a run
            // that stops in between re-detects it and finishes it next time.
            const savedAt = new Date();
            const backupDocs = backups.map((x) => ({ _id: new mongoose.Types.ObjectId(), ...x, savedAt }));
            if (backupDocs.length) await withRetry("backup", () => insertBackups(backupColl, backupDocs));
            if (bookingOps.length) await withRetry("bookings", () => bookingsColl.bulkWrite(bookingOps, { ordered: false }));
            if (customOps.length) await withRetry("customizations", () => customColl.bulkWrite(customOps, { ordered: false }));
            if (reportOps.length) await withRetry("reports", () => reportsColl.bulkWrite(reportOps, { ordered: false }));
        }
        const done = Math.min(i + BATCH_SIZE, candidates.length);
        if (done % 500 === 0 || done === candidates.length) console.log(`  processed ${done}/${candidates.length}`);
    }

    console.log("\n\n===== SUMMARY =====");
    console.log(stats);
    console.log("Reports per tenant:", perTenant);
    if (unrecognized.length) console.log("Markup not recognized (left unchanged):", unrecognized.slice(0, 20), unrecognized.length > 20 ? `... +${unrecognized.length - 20}` : "");
    console.log("Samples:", JSON.stringify(samples, null, 2));
    if (APPLY) console.log(`\nDONE. Originals saved in collection '${backupName}'. Undo: node scripts/repair-bulk-report-dates.js --restore ${backupName}`);
    else console.log("\nDRY RUN only. Nothing was written. Run with --apply to fix.");
};

main()
    .catch((err) => {
        console.error("\nREPAIR FAILED:", err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
