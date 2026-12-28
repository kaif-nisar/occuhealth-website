import mongoose from "mongoose";
import { asyncHandler } from "../utils/asyncHandler.js";
import { reports } from "../models/reportData.model.js";
import { newBooking } from "../models/NewBooking.model.js";
import { User } from "../models/user.model.js";
import { customization } from "../models/printsetting.model.js";
import { defaultpdfsetting } from "../models/defaultpdfsettings.model.js";
import { SmartReportNote } from "../models/smartReportNote.model.js";
import { isAdminActor } from "../services/bookingFinance.service.js";
import { SMART_REPORT_DRAFTS } from "../services/smartReportDrafts.js";
import {
    MAX_HISTORY_REPORTS,
    SMART_REPORT_CSS,
    buildSmartReportData,
    normalizeTestKey,
    renderSmartReportBody,
    renderSmartReportFooter,
    renderSmartReportHeader,
} from "../services/smartReport.service.js";
import { checkReportDownloadEligibility, smartReportPdfTools } from "./pdfgenerator.controller.js";

const ELIGIBLE_STATUSES = new Set(["completed", "partially completed", "partial completed", "partial"]);
const BOOKING_FIELDS = "_id bookingId patientName patientPhone gender year date createdAt status subFranchiseeId createdBy tenantId";
const CM_TO_PX = 37.7952755906;
const MAX_CANDIDATES = 30;

const idOf = (value) => String(value?._id || value || "");
const tenantIdOf = (user) => idOf(user?.tenantId);
const isEligible = (booking) => ELIGIBLE_STATUSES.has(String(booking?.status || "").trim().toLowerCase());
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const textField = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/* --------------------------------------------------------- patient matching */

const normalizeName = (name) => String(name || "").replace(/\s+/g, " ").trim().toLowerCase();

// Last 10 digits, or "" when the number is missing or a filler such as 0000000000.
const normalizePhone = (phone) => {
    const digits = String(phone || "").replace(/\D/g, "").slice(-10);
    return digits.length === 10 && !/^(\d)\1+$/.test(digits) ? digits : "";
};

const bookingTime = (booking) => new Date(booking?.date || booking?.createdAt || 0).getTime();
const ownerOf = (booking) => idOf(booking?.subFranchiseeId) || idOf(booking?.createdBy);

// Lab users see every booking of the lab. A franchisee sees its own and its children's.
const canOpenBooking = async (user, booking) => {
    if (isAdminActor(user)) return true;
    const me = user.role === "staff" ? idOf(user.parentUser) : idOf(user);
    if (!me) return false;
    for (let id of [idOf(booking.subFranchiseeId), idOf(booking.createdBy)]) {
        for (let depth = 0; id && depth < 8; depth += 1) {
            if (id === me) return true;
            const account = await User.findById(id).select("parentUser").lean();
            id = idOf(account?.parentUser);
        }
    }
    return false;
};

const loadBooking = async (user, bookingId) => {
    const tenantId = tenantIdOf(user);
    const key = String(bookingId || "").trim();
    if (!tenantId || !key) return { status: 400, message: "Booking ID is required." };
    const booking = await newBooking.findOne({ bookingId: key, tenantId }).select(BOOKING_FIELDS).lean();
    if (!booking || !(await canOpenBooking(user, booking))) return { status: 404, message: "Booking not found." };
    if (!isEligible(booking)) {
        return { status: 409, message: "Smart Report is available only for Completed and Partially Completed bookings." };
    }
    return { booking, tenantId };
};

// Earlier bookings that MAY be the same patient: same lab, same franchisee, same name and
// gender. Most bookings carry no phone number, so a name match alone proves nothing; the
// operator confirms each one, and only a matching phone is pre-selected in the dialog.
const findHistoryCandidates = async (booking, tenantId) => {
    const name = normalizeName(booking.patientName);
    if (!name) return [];
    const pattern = name.split(" ").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
    const found = await newBooking
        .find({ tenantId, _id: { $ne: booking._id }, patientName: { $regex: `^\\s*${pattern}\\s*$`, $options: "i" } })
        .select(BOOKING_FIELDS).sort({ createdAt: -1 }).limit(200).maxTimeMS(15000).lean();

    const phone = normalizePhone(booking.patientPhone);
    return found
        .filter((item) => isEligible(item)
            && ownerOf(item) === ownerOf(booking)
            && normalizeName(item.gender) === normalizeName(booking.gender)
            && bookingTime(item) < bookingTime(booking))
        .sort((a, b) => bookingTime(b) - bookingTime(a))
        .slice(0, MAX_CANDIDATES)
        .map((item) => ({
            bookingId: item.bookingId,
            date: item.date || item.createdAt,
            age: item.year || "",
            gender: item.gender || "",
            phoneMatch: Boolean(phone) && normalizePhone(item.patientPhone) === phone,
        }));
};

export const getSmartReportOptions = asyncHandler(async (req, res) => {
    const { booking, tenantId, status, message } = await loadBooking(req.user, req.query.bookingId);
    if (!booking) return fail(res, status, message);
    return res.status(200).json({
        success: true,
        data: {
            bookingId: booking.bookingId,
            patientName: booking.patientName || "",
            age: booking.year || "",
            gender: booking.gender || "",
            maxHistory: MAX_HISTORY_REPORTS,
            history: await findHistoryCandidates(booking, tenantId),
        },
    });
});

export const downloadSmartReport = asyncHandler(async (req, res) => {
    const { booking, tenantId, status, message } = await loadBooking(req.user, req.body?.bookingId);
    if (!booking) return fail(res, status, message);

    const eligibility = await checkReportDownloadEligibility(req.user, booking._id);
    if (!eligibility.allowed) return fail(res, eligibility.statusCode || 403, eligibility.message);

    const requested = [...new Set((Array.isArray(req.body?.historyBookingIds) ? req.body.historyBookingIds : []).map(String))];
    if (requested.length > MAX_HISTORY_REPORTS) return fail(res, 400, `Select up to ${MAX_HISTORY_REPORTS} earlier reports.`);
    if (requested.length) {
        const allowed = new Set((await findHistoryCandidates(booking, tenantId)).map((item) => item.bookingId));
        if (!requested.every((id) => allowed.has(id))) return fail(res, 400, "A selected earlier report does not match this patient.");
    }

    const [report, history, notes, defaultSettings, customizationDoc] = await Promise.all([
        reports.findOne({ bookingId: booking.bookingId, tenantId }).lean(),
        requested.length ? reports.find({ bookingId: { $in: requested }, tenantId }).lean() : [],
        SmartReportNote.find({ tenantId, isApproved: true }).lean(),
        defaultpdfsetting.findOne({ tenantId }).lean(),
        customization.findOne({ tenantId, bookingId: booking.bookingId }).lean(),
    ]);
    if (!report) return fail(res, 404, "No report is saved for this booking yet.");

    const data = buildSmartReportData({ report, history, notes });
    if (!data.results.length) return fail(res, 422, "This report has no test results that a Smart Report can show.");

    const tools = smartReportPdfTools;
    const withLetterhead = req.body?.withLetterhead === true;
    let letterheadUrl = "";
    let franchiseLayout = null;
    if (withLetterhead) {
        const franchise = await tools.resolveFranchiseLetterheadOverride({ tenantId, bookingId: booking.bookingId, reportId: report._id });
        franchiseLayout = franchise?.layout || null;
        letterheadUrl = franchise?.url || await tools.resolveLetterheadBackgroundImage({
            tenantId, customizationBackgroundImageUrl: customizationDoc?.backgroundImageUrl,
        });
        if (!letterheadUrl) return fail(res, 422, "No letterhead is saved for this lab. Choose the option without letterhead.");
    }

    // Same margins as the lab report, so the letterhead (printed or pre-printed) stays clear.
    const layout = { ...tools.resolveFormat5RenderSettings({ defaultSettings, customizationDoc }), ...(franchiseLayout || {}) };
    const px = (cm) => Math.round(Number(cm) * CM_TO_PX);
    const topPx = px(layout.headermargin);
    const bottomPx = px(layout.footermargin);
    const leftPx = 28 + px(layout.marginLeft);
    const rightPx = 28 + px(layout.marginRight);

    const rendered = await tools.withQueuedPdfPage("smartReportPdf", async (page) => {
        const header = renderSmartReportHeader(data, { topPx, leftPx, rightPx });
        await page.setContent(`<body style="margin:0;width:794px"><div id="h">${header}</div></body>`, { waitUntil: "domcontentloaded" });
        const headerHeight = await page.evaluate(() => Math.ceil(document.getElementById("h").getBoundingClientRect().height));

        await page.setContent(
            `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${SMART_REPORT_CSS}</style></head><body>${renderSmartReportBody(data)}</body></html>`,
            { waitUntil: "domcontentloaded" }
        );
        await tools.waitForPdfDocumentReady(page);
        // No fallback without header here: every page must carry the patient's identity.
        return page.pdf({
            format: "A4",
            printBackground: true,
            displayHeaderFooter: true,
            headerTemplate: header,
            footerTemplate: renderSmartReportFooter({ bottomPx, leftPx, rightPx }),
            // 20px: padding Chromium adds around header and footer templates.
            margin: { top: `${headerHeight + 32}px`, bottom: `${bottomPx + 44}px`, left: `${leftPx}px`, right: `${rightPx}px` },
        });
    });

    const pdf = withLetterhead ? await tools.addBackgroundToPdf(rendered, letterheadUrl, { strict: true }) : rendered;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="SmartReport.pdf"; filename*=UTF-8''${encodeURIComponent(`Smart_${tools.buildPdfFilename(report.patientName, report.bookingId)}`)}`);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(Buffer.from(pdf));
});

/* ------------------------------------------------------------------- notes */

const toClientNote = (note, saved) => ({
    slug: note.slug,
    title: note.title,
    testNames: note.testNames || [],
    about: note.about || "",
    low: note.low || "",
    high: note.high || "",
    isApproved: Boolean(note.isApproved),
    approvedByName: note.approvedByName || "",
    approvedAt: note.approvedAt || null,
    isSaved: saved,
});

const requireLabActor = (req, res) => {
    if (isAdminActor(req.user) && tenantIdOf(req.user)) return true;
    fail(res, 403, "Only the lab can manage Smart Report notes.");
    return false;
};

export const listSmartReportNotes = asyncHandler(async (req, res) => {
    if (!requireLabActor(req, res)) return undefined;
    const saved = await SmartReportNote.find({ tenantId: tenantIdOf(req.user) }).sort({ title: 1 }).lean();
    const slugs = new Set(saved.map((note) => note.slug));
    const drafts = SMART_REPORT_DRAFTS.filter((note) => !slugs.has(note.slug));
    return res.status(200).json({
        success: true,
        data: [...saved.map((note) => toClientNote(note, true)), ...drafts.map((note) => toClientNote(note, false))],
    });
});

export const saveSmartReportNote = asyncHandler(async (req, res) => {
    if (!requireLabActor(req, res)) return undefined;
    const tenantId = tenantIdOf(req.user);
    const body = req.body || {};
    const title = textField(body.title, 120);
    const about = textField(body.about, 400);
    const low = textField(body.low, 400);
    const high = textField(body.high, 400);
    const doctorName = textField(body.doctorName, 100);
    const approve = body.approve === true;

    const testNames = [...new Map(
        [title, ...(Array.isArray(body.testNames) ? body.testNames : [])]
            .map((name) => textField(name, 150)).filter((name) => normalizeTestKey(name))
            .map((name) => [normalizeTestKey(name), name])
    ).values()].slice(0, 30);
    const testKeys = testNames.map(normalizeTestKey);

    if (!title || !testKeys.length) return fail(res, 400, "Test name is required.");
    if (!about && !low && !high) return fail(res, 400, "Write at least one explanation.");
    if (approve && !doctorName) return fail(res, 400, "Enter the name of the doctor who approved this text.");

    const slug = textField(body.slug, 150) || `custom-${normalizeTestKey(title).replace(/ /g, "-")}`;
    const clash = await SmartReportNote.findOne({ tenantId, slug: { $ne: slug }, testKeys: { $in: testKeys } }).select("title").lean();
    if (clash) return fail(res, 409, `One of these test names is already used in "${clash.title}".`);

    // Any change without approval goes back to draft: approved wording is never altered silently.
    const note = await SmartReportNote.findOneAndUpdate(
        { tenantId, slug },
        {
            $set: {
                title, testNames, testKeys, about, low, high,
                isApproved: approve,
                approvedByName: approve ? doctorName : "",
                approvedBy: approve ? req.user._id : null,
                approvedAt: approve ? new Date() : null,
                updatedBy: req.user._id,
            },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    return res.status(200).json({ success: true, data: toClientNote(note, true) });
});

export const deleteSmartReportNote = asyncHandler(async (req, res) => {
    if (!requireLabActor(req, res)) return undefined;
    const slug = textField(req.body?.slug, 150);
    const { deletedCount } = await SmartReportNote.deleteOne({ tenantId: new mongoose.Types.ObjectId(tenantIdOf(req.user)), slug });
    return deletedCount ? res.status(200).json({ success: true }) : fail(res, 404, "Note not found.");
});
