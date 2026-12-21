import { reports } from "../models/reportData.model.js";
import { User } from "../models/user.model.js";
import { Tenant } from "../models/tenant.model.js";
import { getpdfcontrolleruser } from "./pdfgenerator.controller.js";
import { REPORT_QR_PATH } from "../utils/reportQrLink.js";

// Scanning a report's QR code opens GET /api/report-pdf/:reportRef/:tenantId, which
// answers with the PDF itself as an attachment, so the phone downloads the report
// with no page in between. Same report lookup, lab format and get-pdf-user renderer as
// the old download_reports.html button, but always on the lab's letterhead (that button
// sent DownloadPdf: true, which left the letterhead out).

// Apps that open a shared link only to draw a preview card. They get a small page
// instead, so a WhatsApp message or a chat preview does not start a PDF render.
const LINK_PREVIEW_AGENTS = [
    "whatsapp",
    "facebookexternalhit",
    "facebot",
    "telegrambot",
    "twitterbot",
    "slackbot",
    "slack-imgproxy",
    "linkedinbot",
    "discordbot",
    "skypeuripreview",
    "bingpreview",
    "googlebot",
    "bingbot",
    "applebot",
    "pinterestbot",
    "redditbot",
    "embedly",
    "yandexbot",
    "duckduckbot",
];

const OBJECT_ID_PATTERN = /^[a-f0-9]{24}$/i;

const isLinkPreviewAgent = (req) => {
    const userAgent = String(req.get("User-Agent") || "").toLowerCase();
    return LINK_PREVIEW_AGENTS.some((agent) => userAgent.includes(agent));
};

const escapeHtml = (value) =>
    String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

const buildMessagePage = (title, message) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:Arial,Helvetica,sans-serif;background:#f5f6f8;color:#212121}
main{max-width:420px;margin:24px;padding:24px;background:#fff;border-radius:8px;box-shadow:0 1px 6px rgba(0,0,0,.12);text-align:center}
h1{font-size:1.15rem;margin:0 0 8px}
p{margin:0;line-height:1.5;color:#555}
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body>
</html>`;

const sendMessagePage = (res, sendBody, status, title, message) => {
    if (res.headersSent) return;
    res.status(status);
    res.set({
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, private",
        "X-Robots-Tag": "noindex, nofollow",
    });
    res.removeHeader("Content-Disposition");
    sendBody(buildMessagePage(title, message));
};

// Same order of lookup as ReportData-user: the QR carries the report _id, older
// links may carry the booking id. The report must belong to the tenant in the link.
const findQrReport = async (reportRef, tenantId) => {
    if (!reportRef || !OBJECT_ID_PATTERN.test(tenantId)) return null;

    if (OBJECT_ID_PATTERN.test(reportRef)) {
        const byId = await reports.findOne({ _id: reportRef, tenantId }).select("_id").lean();
        if (byId) return byId;
    }

    return reports.findOne({ bookingId: reportRef, tenantId }).select("_id").lean();
};

// The lab's format and model type, resolved exactly as ReportData-user hands them
// to the old download page.
const resolveLabPdfOptions = async (tenantId) => {
    try {
        const [adminUser, fallbackUser, tenantDoc] = await Promise.all([
            User.findOne({ tenantId, role: "admin" }).select("pdfFormat").lean(),
            User.findOne({ tenantId }).select("pdfFormat").lean(),
            Tenant.findById(tenantId).select("modelType").lean(),
        ]);
        const labUser = adminUser || fallbackUser;
        return {
            pdfFormat: labUser?.pdfFormat || "",
            layerOne: tenantDoc?.modelType || "",
        };
    } catch (error) {
        // get-pdf-user falls back to the saved customization and the tenant admin.
        console.warn("[Report QR] Could not resolve the lab's PDF format:", error?.message || error);
        return { pdfFormat: "", layerOne: "" };
    }
};

const downloadReportPdfFromQr = async (req, res) => {
    const sendBody = res.send.bind(res);
    const reportRef = String(req.params.reportRef || "").trim();
    const tenantId = String(req.params.tenantId || "").trim();

    if (isLinkPreviewAgent(req)) {
        return sendMessagePage(res, sendBody, 200, "Lab Report",
            "Open this link on your phone or computer to download the lab report (PDF).");
    }

    let report;
    try {
        report = await findQrReport(reportRef, tenantId);
    } catch (error) {
        console.error("[Report QR] Report lookup failed:", error?.message || error);
        return sendMessagePage(res, sendBody, 500, "Report unavailable",
            "The report could not be downloaded right now. Please scan the QR code again in a moment.");
    }

    if (!report) {
        return sendMessagePage(res, sendBody, 404, "Report not found",
            "This report is not available. Please contact the lab that issued it.");
    }

    res.set({
        "Cache-Control": "no-store, private",
        "X-Robots-Tag": "noindex, nofollow",
    });

    // Scanner apps sometimes check a link with HEAD first: answer without rendering.
    if (req.method === "HEAD") {
        res.status(200).set({
            "Content-Type": "application/pdf",
            "Content-Disposition": "attachment",
        });
        return res.end();
    }

    const { pdfFormat, layerOne } = await resolveLabPdfOptions(tenantId);

    req.body = {
        value1: String(report._id),
        checkBox: false,
        DownloadPdf: false,
        pdfFormat,
        layerOne,
    };

    // A report opened from its QR code always carries the lab's letterhead. get-pdf-user then
    // ignores the letterhead flags, falls back to the lab's other letterheads if the saved one
    // no longer loads, and answers with an error page instead of a PDF without the letterhead.
    // Set on res.locals, not req.body, so no request can switch it on or off.
    res.locals.requireLetterhead = true;

    // get-pdf-user reports failures as JSON or plain text for the old page's fetch().
    // Someone who scanned the code sees a readable message instead.
    res.send = (body) => {
        if (res.statusCode >= 400) {
            return sendMessagePage(res, sendBody, res.statusCode, "Report unavailable",
                "The report could not be downloaded right now. Please scan the QR code again in a moment.");
        }
        return sendBody(body);
    };

    return getpdfcontrolleruser(req, res);
};

// Reports printed before this change carry
// /pages/pages/download_reports.html?value=<report>&id=<tenant> in their QR code
// (and saved report footers still hold that image). Send those links to the
// direct download too, so no QR code ever opens the old page.
const redirectLegacyReportDownloadPage = (req, res, next) => {
    const reportRef = String(req.query.value || "").trim();
    const tenantId = String(req.query.id || "").trim();
    if (!reportRef || !tenantId) return next();

    res.set("Cache-Control", "no-store");
    return res.redirect(302, `${REPORT_QR_PATH}/${encodeURIComponent(reportRef)}/${encodeURIComponent(tenantId)}`);
};

export { downloadReportPdfFromQr, redirectLegacyReportDownloadPage };
