// Link printed in every report's QR code. Opening it downloads the report PDF
// straight away (see reportQrDownload.controller.js): no page is shown first.
// The report pages in private/pages/pages build the same URL in the browser;
// keep them in step with REPORT_QR_PATH.
export const REPORT_QR_PATH = "/api/report-pdf";

export const buildReportQrDownloadUrl = (origin, reportRef, tenantId) => {
    const cleanOrigin = String(origin || "").trim().replace(/\/+$/, "");
    const ref = String(reportRef ?? "").trim();
    const tid = String(tenantId ?? "").trim();
    if (!cleanOrigin || !ref || !tid) return "";
    return `${cleanOrigin}${REPORT_QR_PATH}/${encodeURIComponent(ref)}/${encodeURIComponent(tid)}`;
};
