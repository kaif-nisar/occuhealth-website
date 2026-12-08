import mongoose from "mongoose";
import { reports } from "../../models/reportData.model.js";
import { customization } from "../../models/printsetting.model.js";
import { acceptedBarcode } from "../../models/samples.model.js";
import { CatalogResolver, idString } from "./catalogResolver.js";
import { ATTACHMENT_FORMAT } from "./registry.js";
import {
    buildExceptionMatcher,
    decideRetention,
    eligibleFrom,
    getBookingAgeReference,
    isCancelledStatus,
    isEligible,
    isTruthyFlag,
    cutoffForRetention,
    normalizePolicy,
} from "./policy.js";

/*
 * Builds the evidence for each booking and asks the policy for a decision.
 *
 * Evidence sources (all of them are read; more evidence can only make a booking
 * be kept LONGER, never shorter):
 *   1. booking.tableData[].ids        -> tests / panels / packages (tenant aware)
 *   2. acceptedbarcodes.barcodes[]    -> tests accepted for the booking's samples
 *   3. reports.CategoryAndTest.tests  -> rows saved as documented (attributed by testId)
 *   4. reports.isdocumented and customizations.isdocumented (PDF saved as documented)
 */

const HEX24 = /^[a-f0-9]{24}$/i;

/** All stored forms of a tenant id (ObjectId, legacy hex string) plus "no tenant". */
export function tenantVariants(tenantId) {
    const hex = idString(tenantId);
    if (!HEX24.test(hex)) return tenantId === null || tenantId === undefined ? [] : [tenantId];
    return [new mongoose.Types.ObjectId(hex), hex];
}

/** Filter value for child records of a tenant's booking: the tenant itself, or no tenant at all. */
export const tenantMatch = (tenantId) => ({ $in: [...tenantVariants(tenantId), null] });

export const BOOKING_PROJECTION = Object.freeze({
    _id: 1,
    bookingId: 1,
    tenantId: 1,
    status: 1,
    createdAt: 1,
    date: 1,
    cancelledAt: 1,
    patientName: 1,
    "tableData.testName": 1,
    "tableData.barcodeId": 1,
    "tableData.ids": 1,
});

const REPORT_PROJECTION = Object.freeze({
    _id: 1,
    bookingId: 1,
    tenantId: 1,
    isdocumented: 1,
    "CategoryAndTest.tests.testId": 1,
    "CategoryAndTest.tests.isDocumented": 1,
});

const CUSTOMIZATION_PROJECTION = Object.freeze({ _id: 1, bookingId: 1, reportId: 1, isdocumented: 1, format: 1 });
const ACCEPTED_PROJECTION = Object.freeze({ _id: 1, bookingId: 1, "barcodes.testIds": 1, "barcodes.testandpannelArray": 1 });

const groupBy = (docs, keyFn) => {
    const map = new Map();
    for (const doc of docs) {
        const key = keyFn(doc);
        if (!key) continue;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(doc);
    }
    return map;
};

export class BookingClassifier {
    constructor({ policy, cutoffs, resolver = null }) {
        this.policy = normalizePolicy(policy);
        this.cutoffs = cutoffs;
        this.isExceptionName = buildExceptionMatcher(this.policy.documentedExceptionKeywords);
        this.resolver = resolver || new CatalogResolver({ isExceptionName: this.isExceptionName });
    }

    async prepareTenant(tenantId) {
        await this.resolver.prepareTenant(tenantId);
    }

    /** Loads every supplementary signal for a batch of bookings of ONE tenant. */
    async loadSignals(tenantId, bookings) {
        const bookingIds = [...new Set(bookings.map((booking) => idString(booking.bookingId)).filter(Boolean))];
        if (!bookingIds.length) {
            return { reportsByBooking: new Map(), customizationsByBooking: new Map(), acceptedByBooking: new Map() };
        }

        // bookingId is unique across the whole system, so the report is looked up
        // globally: a report stored with a wrong tenant still counts as evidence.
        const reportDocs = await reports.collection
            .find({ bookingId: { $in: bookingIds } }, { projection: REPORT_PROJECTION })
            .toArray();

        // customizations.reportId is an ObjectId; legacy rows may hold the hex string.
        const reportIds = reportDocs.flatMap((doc) => (doc._id ? [doc._id, idString(doc._id)] : []));
        const customizationDocs = await customization.collection
            .find(
                {
                    tenantId: tenantMatch(tenantId),
                    $or: [
                        { bookingId: { $in: bookingIds } },
                        ...(reportIds.length ? [{ reportId: { $in: reportIds } }] : []),
                    ],
                },
                { projection: CUSTOMIZATION_PROJECTION }
            )
            .toArray();

        const acceptedDocs = await acceptedBarcode.collection
            .find({ tenantId: tenantMatch(tenantId), bookingId: { $in: bookingIds } }, { projection: ACCEPTED_PROJECTION })
            .toArray();

        const reportBookingById = new Map(reportDocs.map((doc) => [idString(doc._id), idString(doc.bookingId)]));
        return {
            reportsByBooking: groupBy(reportDocs, (doc) => idString(doc.bookingId)),
            customizationsByBooking: groupBy(customizationDocs, (doc) =>
                idString(doc.bookingId) || reportBookingById.get(idString(doc.reportId)) || ""
            ),
            acceptedByBooking: groupBy(acceptedDocs, (doc) => idString(doc.bookingId)),
        };
    }

    bookingRows(booking) {
        return (Array.isArray(booking?.tableData) ? booking.tableData : []).map((row) => ({
            ids: Array.isArray(row?.ids) ? row.ids : [],
            names: row?.testName || "",
        }));
    }

    acceptedRows(acceptedDocs = []) {
        return acceptedDocs.flatMap((doc) =>
            (Array.isArray(doc?.barcodes) ? doc.barcodes : []).map((barcode) => ({
                ids: Array.isArray(barcode?.testIds) ? barcode.testIds : [],
                names: Array.isArray(barcode?.testandpannelArray) ? barcode.testandpannelArray : [],
            }))
        );
    }

    documentedReportRows(reportDocs = []) {
        const rows = [];
        for (const report of reportDocs) {
            for (const group of Array.isArray(report?.CategoryAndTest) ? report.CategoryAndTest : []) {
                for (const row of Array.isArray(group?.tests) ? group.tests : []) {
                    if (isTruthyFlag(row?.isDocumented)) rows.push(row);
                }
            }
        }
        return rows;
    }

    /** Attributes a documented report row to a catalogue test through its testId. */
    attributeRow(row, tenantId) {
        const testId = idString(row?.testId);
        const docs = HEX24.test(testId) ? this.resolver.candidates("test", testId, tenantId) : [];
        if (!docs.length) return { attribution: "unknown", name: "", testId };
        const display = this.resolver.preferred(docs, tenantId);
        const exception = docs.every((doc) => this.isExceptionName(doc.Name) || this.isExceptionName(doc.Short_name));
        return {
            attribution: exception ? "exception" : "regular",
            name: String(display?.Name || display?.Short_name || "").trim(),
            testId,
        };
    }

    /**
     * Classifies a batch of bookings of ONE tenant.
     * Returns an array of decisions in the same order as `bookings`.
     */
    async classifyBatch(tenantId, bookings, { detailed = false } = {}) {
        if (!bookings.length) return [];
        const signals = await this.loadSignals(tenantId, bookings);

        const allRows = [];
        const extraTestIds = [];
        for (const booking of bookings) {
            const key = idString(booking.bookingId);
            allRows.push(...this.bookingRows(booking));
            allRows.push(...this.acceptedRows(signals.acceptedByBooking.get(key)));
            extraTestIds.push(...this.documentedReportRows(signals.reportsByBooking.get(key)).map((row) => row.testId));
        }
        await this.resolver.prefetch(allRows, extraTestIds);

        return bookings.map((booking) => this.classifyOne(booking, tenantId, signals, { detailed }));
    }

    classifyOne(booking, tenantId, signals, { detailed = false } = {}) {
        const key = idString(booking.bookingId);
        const reportDocs = signals.reportsByBooking.get(key) || [];
        const customizationDocs = signals.customizationsByBooking.get(key) || [];
        const acceptedDocs = signals.acceptedByBooking.get(key) || [];

        const tests = [];
        let unresolved = 0;
        for (const row of this.bookingRows(booking)) {
            const resolved = this.resolver.resolveRow(row, tenantId);
            tests.push(...resolved.entries.map((entry) => ({ ...entry, source: "booking" })));
            unresolved += resolved.unresolved;
        }
        for (const row of this.acceptedRows(acceptedDocs)) {
            const resolved = this.resolver.resolveRow(row, tenantId);
            tests.push(...resolved.entries.map((entry) => ({ ...entry, source: "accepted sample" })));
            unresolved += resolved.unresolved;
        }

        const rows = this.documentedReportRows(reportDocs).map((row) => this.attributeRow(row, tenantId));
        const reportFlag = reportDocs.some((doc) => isTruthyFlag(doc.isdocumented));
        const customizationFlag = customizationDocs.some(
            (doc) => doc.format !== ATTACHMENT_FORMAT && isTruthyFlag(doc.isdocumented)
        );

        const evidence = {
            cancelled: isCancelledStatus(booking.status),
            tests,
            unresolved,
            rows,
            reportFlag,
            customizationFlag,
        };
        const verdict = decideRetention(evidence);
        const ageReference = getBookingAgeReference(booking);
        const eligible = isEligible(ageReference, verdict.retention, this.cutoffs);

        const decision = {
            bookingObjectId: booking._id,
            bookingId: key,
            tenantId,
            status: booking.status || "",
            patientName: String(booking.patientName || "").slice(0, 80),
            createdAt: booking.createdAt || null,
            date: booking.date || null,
            ageReference,
            cls: verdict.cls,
            retention: verdict.retention,
            reason: verdict.reason,
            documentedTests: verdict.documentedTests,
            exceptionTests: verdict.exceptionTests,
            eligible,
            cutoff: cutoffForRetention(verdict.retention, this.cutoffs),
            eligibleFrom: eligibleFrom(ageReference, verdict.retention, this.policy),
            barcodes: [...new Set((booking.tableData || []).map((row) => String(row?.barcodeId || "").trim()).filter(Boolean))],
            reportIds: reportDocs.map((doc) => doc._id),
            hasReport: reportDocs.length > 0,
        };

        if (detailed) {
            decision.evidence = {
                tests: tests.map((test) => ({
                    id: test.id,
                    name: test.name,
                    documented: test.documented,
                    exception: test.exception,
                    via: test.via,
                    source: test.source,
                })),
                unresolved,
                documentedReportRows: rows,
                reportIsDocumented: reportFlag,
                customizationIsDocumented: customizationFlag,
                customizations: customizationDocs.length,
                acceptedSampleRecords: acceptedDocs.length,
                reports: reportDocs.length,
            };
        }
        return decision;
    }
}
