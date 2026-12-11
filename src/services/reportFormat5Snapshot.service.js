/**
 * ============================================================================
 * REPORT FORMAT 5 — SERVER-SIDE SNAPSHOT BUILDER
 * ============================================================================
 * File: src/services/reportFormat5Snapshot.service.js
 *
 * The Format 5 PDF engine (reportFormat5Pdf.controller.js) renders the
 * `header` / `htmlContent` / `footer` snapshot that the Format 5 viewer page
 * (private/pages/pages/reportFormat5.js) saves through `adding-pdf-data`.
 *
 * Some reports never get that snapshot — e.g. Bulk Booking auto-finalize saves
 * legacy (Format 1-4 style) markup, and a franchisee may download a report the
 * admin never opened on the Format 5 page. Feeding that legacy markup to the
 * Format 5 engine breaks the whole PDF structure.
 *
 * This service rebuilds the exact Format 5 markup on the server from the saved
 * report data — a 1:1 port of the viewer's `buildHeaderElement`,
 * `buildBodySections` and `buildFooterElement` — so every user gets the same
 * PDF the admin downloads from the Format 5 page.
 *
 * KEEP IN SYNC with private/pages/pages/reportFormat5.js (section 1 + 3).
 * ============================================================================
 */

import * as cheerio from "cheerio";
import mongoose from "mongoose";
import { createCanvas } from "canvas";
import JsBarcode from "jsbarcode";
import qr from "qrcode";
import { reports } from "../models/reportData.model.js";
import { newBooking } from "../models/NewBooking.model.js";
import { acceptedBarcode } from "../models/samples.model.js";
import { customization } from "../models/printsetting.model.js";
import { defaultpdfsetting } from "../models/defaultpdfsettings.model.js";
import { Tenant } from "../models/tenant.model.js";
import { resolveInvestigationShortNames } from "../controllers/reportData.controller.js";

const REPORT_TIME_ZONE = "Asia/Kolkata";

/* =========================================================================
 * 1. UTILITY HELPERS (ported from reportFormat5.js)
 * ========================================================================= */

const escapeHtml = (value) =>
    String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

const parseBool = (value, fallback = false) => {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
        const norm = value.trim().toLowerCase();
        if (norm === "true" || norm === "1" || norm === "yes") return true;
        if (norm === "false" || norm === "0" || norm === "no") return false;
    }
    return fallback;
};

const stripHtmlTags = (raw) => {
    if (!raw) return "";
    const $ = cheerio.load(`<div>${String(raw)}</div>`, null, false);
    return $.root().text().replace(/\s+/g, " ").trim();
};

const normalizeText = (value) =>
    stripHtmlTags(String(value ?? ""))
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();

const sanitizeRichHtml = (raw) => {
    if (!raw) return "";
    const $ = cheerio.load(String(raw), null, false);
    $("script, iframe, object, embed, link").remove();
    $("*").each((_, el) => {
        Object.keys(el.attribs || {}).forEach((name) => {
            const lower = name.toLowerCase();
            const value = String(el.attribs[name] || "");
            if (lower.startsWith("on") || (lower === "href" && value.trim().toLowerCase().startsWith("javascript:"))) {
                $(el).removeAttr(name);
            }
        });
    });
    return $.html();
};

/** Returns { y, m, d, hh, mm } of a Date in the report time zone (IST). */
const getZonedParts = (date) => {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: REPORT_TIME_ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
    }).formatToParts(date);
    const get = (type) => Number(parts.find((p) => p.type === type)?.value || 0);
    return { hh: get("hour"), mm: get("minute") };
};

// India has no daylight saving: IST is always UTC+05:30.
const REPORT_TIME_ZONE_OFFSET_MS = 330 * 60 * 1000;
const ZONELESS_DATETIME_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/;
const DMY_DATE_RE = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/;

/**
 * Parses a report date value into an instant.
 * registeredOn / collectedOn / receivedOn / reportedOn are stored as zone-less
 * IST wall-clock strings ("2026-12-11T20:30", written by the browser and by bulk
 * booking). `new Date()` would read them in the *server's* zone (UTC), adding
 * 5:30 and pushing evening reports onto the next day, so read them as IST here.
 * Values with an explicit zone ("...Z", "+05:30") and Date objects are unchanged.
 */
const parseReportDateValue = (rawDate) => {
    if (typeof rawDate === "string") {
        const trimmed = rawDate.trim();
        const m = trimmed.match(ZONELESS_DATETIME_RE);
        if (m) {
            const wallClockMs = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
            return new Date(wallClockMs - REPORT_TIME_ZONE_OFFSET_MS);
        }
        // DD-MM-YYYY (Indian order, as parseSafeDate in the report pages). new Date()
        // would read "11-12-2026" in US order as 12 Nov.
        const dmy = trimmed.match(DMY_DATE_RE);
        if (dmy) {
            return new Date(Date.UTC(+dmy[3], +dmy[2] - 1, +dmy[1]) - REPORT_TIME_ZONE_OFFSET_MS);
        }
    }
    return new Date(rawDate);
};

/** Compact clinical date formatter: "25-Nov-26, 09:15 AM" (same as viewer, IST). */
const formatClinicalDate = (rawDate, rawTime) => {
    if (!rawDate) return "";
    let parsed = parseReportDateValue(rawDate);
    if (Number.isNaN(parsed.getTime()) && typeof rawDate === "string") {
        const parts = rawDate.split(/[-/]/);
        if (parts.length === 3) {
            const [p1, p2, p3] = parts.map(Number);
            // IST midnight of that day, whatever the server zone is.
            if (p3 > 1900) parsed = new Date(Date.UTC(p3, p2 - 1, p1) - REPORT_TIME_ZONE_OFFSET_MS);
            else if (p1 > 1900) parsed = new Date(Date.UTC(p1, p2 - 1, p3) - REPORT_TIME_ZONE_OFFSET_MS);
        }
    }
    if (Number.isNaN(parsed.getTime())) {
        return `${rawDate}${rawTime ? ` ${rawTime}` : ""}`.trim();
    }
    const dateStr = parsed.toLocaleDateString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "2-digit",
        timeZone: REPORT_TIME_ZONE,
    });
    if (rawTime && String(rawTime).trim()) {
        return `${dateStr}, ${String(rawTime).trim()}`;
    }
    const { hh, mm } = getZonedParts(parsed);
    if (hh === 0 && mm === 0) return dateStr;
    const timeStr = parsed.toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
        timeZone: REPORT_TIME_ZONE,
    });
    return `${dateStr}, ${timeStr}`;
};

/** Picks the patient's gender line out of a multi-gender reference text. */
const pickReferenceForGender = (refStr, gender) => {
    const g = String(gender || "").trim().toLowerCase();
    const isFemale = /^(f|female|woman|girl)\b/.test(g);
    const isMale = !isFemale && /^(m|male|man|boy)\b/.test(g);
    if (!isFemale && !isMale) return refStr;

    const segments = String(refStr || "")
        .split(/\r?\n|;|\|/)
        .map((s) => s.trim())
        .filter(Boolean);
    if (segments.length < 2) return refStr;

    const femaleRe = /\b(female|females|women|woman|f)\b\s*[:\-–(]?/i;
    const maleRe = /\b(male|males|men|man|m)\b\s*[:\-–(]?/i;
    const match = segments.find((seg) => (isFemale ? femaleRe.test(seg) : maleRe.test(seg)));
    return match || refStr;
};

/** Same abnormal-result rules as the viewer (and Lab Report). */
const evaluateReferenceFlag = (rawValue, rawReference, patientGender) => {
    const valStr = String(rawValue ?? "").trim();
    const refStr = pickReferenceForGender(String(rawReference ?? "").trim(), patientGender);

    if (!valStr) {
        return { isAbnormal: false, flag: "", isNumeric: false };
    }

    const numVal = parseFloat(valStr.replace(/,/g, ""));
    const isPureNumeric = !Number.isNaN(numVal) && /^-?\d+(?:\.\d+)?$/.test(valStr.replace(/,/g, ""));

    if (isPureNumeric && refStr) {
        const rangeMatch = refStr.match(/(-?\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(-?\d+(?:\.\d+)?)/i);
        if (rangeMatch) {
            const low = parseFloat(rangeMatch[1]);
            const high = parseFloat(rangeMatch[2]);
            if (Number.isFinite(low) && Number.isFinite(high)) {
                if (numVal < low) return { isAbnormal: true, flag: "L", isNumeric: true };
                if (numVal > high) return { isAbnormal: true, flag: "H", isNumeric: true };
                return { isAbnormal: false, flag: "", isNumeric: true };
            }
        }

        const upperMatch = refStr.match(/^(?:<=|<|up\s*to)\s*(-?\d+(?:\.\d+)?)/i);
        if (upperMatch) {
            const limit = parseFloat(upperMatch[1]);
            if (Number.isFinite(limit) && numVal > limit) {
                return { isAbnormal: true, flag: "H", isNumeric: true };
            }
        }

        const lowerMatch = refStr.match(/^(?:>=|>)\s*(-?\d+(?:\.\d+)?)/i);
        if (lowerMatch) {
            const limit = parseFloat(lowerMatch[1]);
            if (Number.isFinite(limit) && numVal < limit) {
                return { isAbnormal: true, flag: "L", isNumeric: true };
            }
        }
    }

    const lowerVal = valStr.toLowerCase();
    const lowerRef = refStr.toLowerCase();
    const isNegatedDetected = /\b(not|non|un)[\s-]*detected\b/.test(lowerVal);
    if (
        (lowerVal.includes("positive") && !lowerRef.includes("positive")) ||
        (lowerVal.includes("reactive") && !lowerVal.includes("non-reactive") && !lowerVal.includes("non reactive") && !lowerVal.includes("nonreactive")) ||
        (/\babnormal\b/.test(lowerVal) && !lowerRef.includes("abnormal")) ||
        (/\bdetected\b/.test(lowerVal) && !isNegatedDetected && !/^\s*detected\b/.test(lowerRef))
    ) {
        return { isAbnormal: true, flag: "H", isNumeric: false };
    }

    return { isAbnormal: false, flag: "", isNumeric: isPureNumeric };
};

/* =========================================================================
 * 2. SPECIMEN BARCODE MATCHING (ported from reportFormat5.js)
 * ========================================================================= */

const collectAllSpecimenEntries = (report, bookingData) => {
    const entries = [];
    const addEntry = (rawBarcode, rawType, rawTestNames = []) => {
        const barcodeId = String(rawBarcode ?? "").trim();
        const sampleType = String(rawType ?? "").trim();
        const testNames = Array.isArray(rawTestNames)
            ? rawTestNames.map(normalizeText).filter(Boolean)
            : String(rawTestNames ?? "")
                .split(/[,;/|]/)
                .map(normalizeText)
                .filter(Boolean);

        if (!barcodeId && !sampleType) return;
        entries.push({ barcodeId, sampleType, testNames });
    };

    if (Array.isArray(report?.CategoryAndTest)) {
        report.CategoryAndTest.forEach((sec) => {
            (sec?.sampleDetails || []).forEach((s) =>
                addEntry(s?.barcodeId || s?.confirmBarcodeId || s?.barcode, s?.sampleType || s?.typeOfSample, s?.testNames)
            );
        });
    }

    if (Array.isArray(report?.sampleDetails)) {
        report.sampleDetails.forEach((s) =>
            addEntry(s?.barcodeId || s?.confirmBarcodeId || s?.barcode, s?.sampleType || s?.typeOfSample, s?.testNames)
        );
    }

    const bookingTable = report?.bookingTableData || bookingData?.tableData || [];
    if (Array.isArray(bookingTable)) {
        bookingTable.forEach((row) =>
            addEntry(
                row?.confirmBarcodeId || row?.barcodeId || row?.barcode,
                row?.sampleType || row?.typeOfSample,
                [row?.testName, row?.panelName, row?.title].filter(Boolean)
            )
        );
    }

    const acceptedList = bookingData?.acceptedbarcode || report?.acceptedbarcode || [];
    if (Array.isArray(acceptedList)) {
        acceptedList.forEach((item) => {
            if (typeof item === "string") {
                addEntry(item, "", []);
            } else if (item && typeof item === "object") {
                addEntry(
                    item?.barcode || item?.barcodeId || item?.confirmBarcodeId,
                    item?.sampleType || item?.typeOfSample,
                    item?.testandpannelArray || item?.testNames || item?.testName
                );
            }
        });
    }

    return entries;
};

const resolveSpecimenForCategory = (categoryData, report, bookingData) => {
    const secSamples = Array.isArray(categoryData?.sampleDetails) ? categoryData.sampleDetails : [];
    const sectionTestNames = new Set();
    [categoryData?.panelName, categoryData?.title, categoryData?.category]
        .map(normalizeText)
        .filter(Boolean)
        .forEach((n) => sectionTestNames.add(n));
    (categoryData?.tests || []).forEach((t) => {
        [t?.Name, t?.testName].map(normalizeText).filter(Boolean).forEach((n) => sectionTestNames.add(n));
    });

    const scoreCandidate = (cand) => {
        let hits = 0;
        (cand.testNames || []).forEach((tn) => {
            if (sectionTestNames.has(tn)) {
                hits += 3;
            } else {
                for (const st of sectionTestNames) {
                    if (st.includes(tn) || tn.includes(st)) hits += 1;
                }
            }
        });
        return hits;
    };

    if (secSamples.length) {
        let bestSec = null;
        let bestScore = -1;
        secSamples.forEach((s) => {
            const bid = String(s?.barcodeId || s?.confirmBarcodeId || s?.barcode || "").trim();
            const stype = String(s?.sampleType || s?.typeOfSample || "").trim();
            if (!bid && !stype) return;
            const sc = scoreCandidate({
                testNames: Array.isArray(s?.testNames) ? s.testNames.map(normalizeText) : [],
            });
            if (!bestSec || sc > bestScore) {
                bestSec = { barcodeId: bid, sampleType: stype };
                bestScore = sc;
            }
        });
        if (bestSec && bestSec.barcodeId) return bestSec;
    }

    const allEntries = collectAllSpecimenEntries(report, bookingData);
    let bestMatch = null;
    let bestHits = 0;
    allEntries.forEach((entry) => {
        if (!entry.barcodeId) return;
        const hits = scoreCandidate(entry);
        if (hits > bestHits) {
            bestHits = hits;
            bestMatch = { barcodeId: entry.barcodeId, sampleType: entry.sampleType };
        }
    });
    if (bestMatch) return bestMatch;

    const firstValidSpecimen = allEntries.find((e) => e.barcodeId);
    if (firstValidSpecimen) {
        return {
            barcodeId: firstValidSpecimen.barcodeId,
            sampleType: firstValidSpecimen.sampleType || "",
        };
    }

    return {
        barcodeId: String(report?.bookingId || ""),
        sampleType: secSamples[0]?.sampleType || "",
    };
};

/* =========================================================================
 * 3. BARCODE / QR IMAGES (same output as /generate-barcode and /generate-qr)
 * ========================================================================= */

const generateBarcodeDataUrl = (number) => {
    const clean = String(number || "").trim();
    if (!clean) return "";
    try {
        const canvas = createCanvas(800, 180);
        JsBarcode(canvas, clean, {
            format: "CODE128",
            width: 2,
            height: 110,
            fontSize: 20,
            font: "sans-serif",
            textColor: "#000000",
            displayValue: true,
            background: "#ffffff",
            margin: 10,
            textMargin: 5,
        });
        return canvas.toDataURL("image/png");
    } catch (err) {
        console.warn("[Format5 Snapshot] Barcode generation failed:", err?.message || err);
        return "";
    }
};

const generateQrDataUrl = async (link) => {
    if (!link) return "";
    try {
        return await qr.toDataURL(link, { margin: 2 });
    } catch (err) {
        console.warn("[Format5 Snapshot] QR generation failed:", err?.message || err);
        return "";
    }
};

/* =========================================================================
 * 4. HEADER / FOOTER / BODY BUILDERS (ported from reportFormat5.js)
 * ========================================================================= */

const getChronologicalTimestamps = (report) => {
    const regStr = formatClinicalDate(report.registeredOn || report.date || report.createdAt, report.registeredOn ? "" : report.time);
    const collStr = formatClinicalDate(report.collectedOn) || regStr;
    const recStr = formatClinicalDate(report.receivedOn) || collStr;
    const repStr = formatClinicalDate(report.reportedOn || new Date().toISOString()) || recStr;
    return { regStr, collStr, recStr, repStr };
};

const resolveShortInvestigationText = (report) => {
    if (Array.isArray(report?.investigationShortNames) && report.investigationShortNames.length > 0) {
        return report.investigationShortNames.filter(Boolean).join(", ");
    }

    const shortLookup = new Map();
    const addAlias = (full, shortVal) => {
        const f = normalizeText(full);
        const s = String(shortVal ?? "").trim();
        if (f && s) shortLookup.set(f, s);
    };

    (report?.CategoryAndTest || []).forEach((cat) => {
        if (!cat) return;
        if (cat.panelName && cat.Short_name) addAlias(cat.panelName, cat.Short_name);
        if (cat.title && cat.Short_name) addAlias(cat.title, cat.Short_name);
        (cat.tests || []).forEach((t) => {
            const full = t?.Name || t?.testName;
            const sh = t?.Short_name || t?.shortName || t?.defaultShortName;
            if (full && sh) addAlias(full, sh);
        });
    });

    const tokens = [];
    const seen = new Set();
    const pushToken = (rawName, explicitShort = "") => {
        const clean = String(rawName ?? "").trim();
        if (!clean) return;
        const resolved = String(explicitShort || shortLookup.get(normalizeText(clean)) || clean).trim();
        const key = normalizeText(resolved);
        if (!seen.has(key)) {
            seen.add(key);
            tokens.push(resolved);
        }
    };

    if (Array.isArray(report?.uniquetestArray) && report.uniquetestArray.length) {
        report.uniquetestArray.forEach((item) => {
            const whole = String(item ?? "").trim();
            if (!whole) return;
            if (shortLookup.has(normalizeText(whole))) {
                pushToken(whole);
            } else {
                whole.split(",").map((s) => s.trim()).filter(Boolean).forEach((part) => pushToken(part));
            }
        });
    } else if (typeof report?.uniquetestArray === "string" && report.uniquetestArray.trim()) {
        report.uniquetestArray.split(",").map((s) => s.trim()).filter(Boolean).forEach((part) => pushToken(part));
    } else if (Array.isArray(report?.CategoryAndTest)) {
        report.CategoryAndTest.forEach((cat) => {
            if (cat?.packageName) {
                pushToken(cat.packageName);
            } else if (cat?.panelName || (cat?.title && !String(cat.title).includes("Unknown Title"))) {
                pushToken(cat.panelName || cat.title, cat.Short_name || "");
            } else if (cat?.category) {
                pushToken(cat.category);
            }
        });
    }

    return tokens.join(", ");
};

const buildHeaderHtml = (report, activeSpecimen, barcodeMap, isLayerOneTenant) => {
    const { regStr, collStr, recStr, repStr } = getChronologicalTimestamps(report);

    const barcodeNumber = activeSpecimen?.barcodeId || report.bookingId || "";
    const barcodeImgUrl = barcodeMap.get(barcodeNumber) || "";
    const sampleDisplay = activeSpecimen?.sampleType
        ? `${activeSpecimen.sampleType}${activeSpecimen.barcodeId ? ` (${activeSpecimen.barcodeId})` : ""}`
        : (activeSpecimen?.barcodeId ? `Barcode: ${activeSpecimen.barcodeId}` : "Standard Specimen");

    const ageText = report.year ? `${report.year} Y` : "";
    const genderText = report.gender ? String(report.gender) : "";
    const ageGenderBadge = [ageText, genderText].filter(Boolean).join(" / ") || "N/A";

    const leftRows = [
        { label: "Ref. By", val: report.doctorName || "Self" },
        ...(!isLayerOneTenant ? [{ label: "Lab / Client", val: report.labName || "Direct" }] : []),
        { label: "Contact", val: report.phone || report.address || "—" },
        { label: "Specimen", val: sampleDisplay, id: "oh5HeaderSpecimenVal" },
    ];

    const investNames = resolveShortInvestigationText(report);
    const isLongInvest = investNames.length > 85;
    const investHtml = investNames
        ? `<div class="oh5-header-invest investigationDiv${isLongInvest ? " oh5-header-invest--full" : ""}" id="investDiv">
               <span class="tags oh5-invest-label">Investigations :</span>
               <span class="value oh5-invest-value" data-field="uniquetestArray">${escapeHtml(investNames)}</span>
           </div>`
        : "";

    return `<div class="oh5-header-card" data-active-barcode="${escapeHtml(barcodeNumber)}">
            <div class="oh5-header-top-band">
                <div class="oh5-patient-identity">
                    <span class="oh5-patient-name" data-field="patientName">${escapeHtml(report.patientName || "Patient")}</span>
                    <span class="oh5-age-gender" data-field="ageSex">${escapeHtml(ageGenderBadge)}</span>
                    <span class="oh5-uhid-pill">Reg/Booking: ${escapeHtml(report.reg_id || report.bookingId || "—")}</span>
                </div>
                <div class="oh5-barcode-box">
                    <div class="oh5-barcode-img-slot">
                        ${barcodeImgUrl
                            ? `<img id="barcodeImage" src="${escapeHtml(barcodeImgUrl)}" alt="Specimen Barcode ${escapeHtml(barcodeNumber)}" />`
                            : ""}
                    </div>
                    <div class="oh5-accession-badge">
                        <span class="oh5-accession-label">Specimen Barcode</span>
                        <span class="oh5-accession-id" id="oh5HeaderBarcodeLabel" data-field="specimenBarcode">${escapeHtml(barcodeNumber || "—")}</span>
                    </div>
                </div>
            </div>

            <div class="oh5-header-grid">
                <div class="oh5-patient-col">
                    <table class="oh5-meta-table">
                        <tbody>
                            ${leftRows.map((r) => `
                                <tr>
                                    <td class="oh5-meta-label">${escapeHtml(r.label)}</td>
                                    <td class="oh5-meta-sep">:</td>
                                    <td class="oh5-meta-val"${r.id ? ` id="${r.id}"` : ""}>${escapeHtml(r.val)}</td>
                                </tr>
                            `).join("")}
                        </tbody>
                    </table>
                </div>
                <div class="oh5-specimen-col">
                    <div class="oh5-ts-grid">
                        <div class="oh5-ts-item"><span class="oh5-ts-lbl">Reg:</span>${escapeHtml(regStr || "—")}</div>
                        <div class="oh5-ts-item"><span class="oh5-ts-lbl">Rep:</span>${escapeHtml(repStr || "—")}</div>
                        <div class="oh5-ts-item"><span class="oh5-ts-lbl">Coll:</span>${escapeHtml(collStr || "—")}</div>
                        <div class="oh5-ts-item"><span class="oh5-ts-lbl">Rec:</span>${escapeHtml(recStr || "—")}</div>
                    </div>
                    ${!isLongInvest ? investHtml : ""}
                </div>
            </div>

            ${isLongInvest ? investHtml : ""}
        </div>`;
};

/**
 * Footer frame with QR + empty signature slots. The PDF engine
 * (`prepareFormat5FooterHtml`) fills images / credentials / visibility from
 * the tenant's signature settings at render time.
 */
const buildFooterHtml = (qrDataUrl) => {
    const makeSlotHtml = (id, slotClass) => `
            <div class="oh5-sign-slot ${slotClass}" id="${id}">
                <div class="oh5-sign-img-wrap"></div>
                <div class="oh5-sign-rule"></div>
                <div class="oh5-sign-cred"></div>
            </div>`;

    return `<div class="oh5-footer-wrap">
            <div class="oh5-footer-top-row">
                <div class="oh5-qr-block" id="qrBlock">
                    ${qrDataUrl
                        ? `<img id="qrimg" class="oh5-qr-img" src="${escapeHtml(qrDataUrl)}" alt="Verify Report QR" />`
                        : ""}
                    <div class="oh5-qr-caption">
                        <span class="oh5-qr-title">Scan to Verify</span>
                    </div>
                </div>
                <div class="signatures oh5-signatures">
                    ${makeSlotHtml("labInchargeSign", "oh5-sign-lab")}
                    ${makeSlotHtml("firstDoctorSign", "oh5-sign-doc1")}
                    ${makeSlotHtml("secondDoctorSign", "oh5-sign-doc2")}
                </div>
            </div>
        </div>`;
};

const sanitizeCategories = (categories) => {
    if (!Array.isArray(categories)) return [];
    return categories
        .map((cat) => {
            if (!cat) return null;
            const validTests = (cat.tests || []).filter((t) => {
                if (!t) return false;
                if (t.isDocumented || t.isInterpretation || t.isMultiHeader) return true;
                if (Array.isArray(t.parameters) && t.parameters.length > 0) return true;
                const valStr = String(t.value ?? t.result ?? "").trim();
                const hasMeta = Boolean(t.remark || t.details);
                return valStr.length > 0 || hasMeta || Boolean(t.Name || t.testName);
            });
            if (!validTests.length && !cat.interpretation && !cat.advice && !cat.notes && !cat.remarks) {
                return null;
            }
            return { ...cat, tests: validTests };
        })
        .filter(Boolean);
};

const buildFlagSlotInnerHtml = (flag, isHighLowEnabled, isRedEnabled) => {
    if (!flag || !isHighLowEnabled) return "";
    return `<span class="HL"><span class="oh5-flag-badge${isRedEnabled ? " is-red" : ""}">${escapeHtml(flag)}</span></span>`;
};

const nullSafe = (v) => (v === null || v === undefined || String(v) === "null" ? "" : String(v));

/** Returns a lightweight row node: { kind: 'row', classes:Set, html } */
const createParameterRow = ({ catIndex, testIndex, paramIndex = null, title, method, value, unit, reference, isSubParam = false }, ctx) => {
    const cleanTitle = stripHtmlTags(title);
    const cleanMethod = stripHtmlTags(method);
    const safeVal = nullSafe(value);
    const safeUnit = nullSafe(unit);
    const safeRef = nullSafe(reference);

    const evalRes = evaluateReferenceFlag(safeVal, safeRef, ctx.patientGender);
    const s = ctx.settings;

    const classes = new Set(["oh5-test-row"]);
    if (isSubParam) ["oh5-param-row", "parameter-row"].forEach((c) => classes.add(c));
    // Sirf abnormal result wali row bold/highlight hoti hai
    if (evalRes.isAbnormal) ["oh5-row--abnormal", "BoldRow", "is-bold-row"].forEach((c) => classes.add(c));

    const redClass = s.HLinred ? " is-red" : "";
    const flagHtml = buildFlagSlotInnerHtml(evalRes.flag, s.HighLow, s.HLinred);
    const paramAttr = paramIndex !== null ? ` data-param-idx="${paramIndex}"` : "";
    const idxAttrs = `data-cat-idx="${catIndex}" data-test-idx="${testIndex}"${paramAttr}`;

    const titleHtml = isSubParam
        ? `<span class="oh5-param-indent"><span class="oh5-test-title test-name">${escapeHtml(cleanTitle)}</span></span>`
        : `<span class="oh5-test-title test-name">${escapeHtml(cleanTitle)}</span>`;

    const methodHtml = cleanMethod
        ? `<span class="methods oh5-method-note">Method: ${escapeHtml(cleanMethod)}</span>`
        : "";

    const html = `
            <td>
                ${titleHtml}
                ${methodHtml}
            </td>
            <td class="oh5-col-result-cell${evalRes.isAbnormal ? " high-low" : ""}">
                <div class="oh5-result-wrap">
                    <span class="oh5-result-spacer" aria-hidden="true"></span>
                    <span class="oh5-result-value cell-edit${evalRes.isAbnormal ? ` is-abnormal${redClass}` : ""}" ${idxAttrs} data-field="value">${escapeHtml(safeVal)}</span>
                    <span class="oh5-flag-slot">${flagHtml}</span>
                </div>
            </td>
            <td class="oh5-unit-cell">
                <span class="cell-edit" ${idxAttrs} data-field="unit">${escapeHtml(safeUnit)}</span>
            </td>
            <td class="oh5-ref-block">
                <span class="oh5-ref-text cell-edit" ${idxAttrs} data-field="reference">${escapeHtml(safeRef)}</span>
            </td>`;

    return { kind: "row", classes, html, testName: cleanTitle };
};

const createCalloutCard = (titleText, htmlBody, extraClass = "") => {
    const cleanHtml = sanitizeRichHtml(htmlBody);
    const $ = cheerio.load(`<div>${cleanHtml}</div>`, null, false);
    const text = $.root().text().replace(/ /g, " ").trim();
    if (!text && !$("img, table, ul, ol").length) return null;

    return {
        kind: "card",
        classes: new Set(["oh5-interpretation-card", "interpretation", ...(extraClass ? [extraClass] : [])]),
        html: `
            <span class="oh5-interpretation-title">${escapeHtml(titleText)}</span>
            <div class="documented-content">${cleanHtml}</div>
        `,
    };
};

const classAttr = (set) => Array.from(set).filter(Boolean).join(" ");

const serializeSectionChild = (node) => {
    if (node.kind === "table") {
        return `<table class="${classAttr(node.classes)}">
                    <thead>
                        <tr>
                            <th>Investigation / Parameter</th>
                            <th class="oh5-col-val">Observed Result</th>
                            <th>Unit</th>
                            <th>Biological Ref. Interval</th>
                        </tr>
                    </thead>
                    <tbody>${node.rows.map((r) => `<tr class="${classAttr(r.classes)}" data-test-name="${escapeHtml(r.testName)}">${r.html}</tr>`).join("")}</tbody>
                </table>`;
    }
    if (node.kind === "documented") {
        return `<div class="${classAttr(node.classes)}">${node.html}</div>`;
    }
    // banner / profile / card
    return `<div class="${classAttr(node.classes)}">${node.html}</div>`;
};

/**
 * Port of `buildBodySections`: returns the body HTML (sections + remarks + end marker).
 */
const buildBodyHtml = (report, ctx) => {
    const sanitizedCats = sanitizeCategories(report.CategoryAndTest || []);
    const rawCats = report.CategoryAndTest || [];
    const s = ctx.settings;
    const sectionsHtml = [];

    sanitizedCats.forEach((cat, safeIdx) => {
        const origCatIdx = rawCats.findIndex((raw) => raw === cat || (raw?.category === cat.category && raw?.title === cat.title));
        const catIdx = origCatIdx >= 0 ? origCatIdx : safeIdx;

        const sectionClasses = new Set(["section", "oh5-category-section"]);
        const children = [];

        const catTitle = String(cat.category || "").trim();
        const isPanel = cat.type === "panel" || (cat.title && cat.title !== cat.category && !String(cat.title).includes("Unknown Title"));
        const panelTitle = isPanel ? String(cat.panelName || cat.title || "").trim() : "";

        const specimen = resolveSpecimenForCategory(cat, report, ctx.bookingData);
        const specimenImg = ctx.barcodeMap.get(specimen.barcodeId) || "";

        if (report.categorizedPDF && safeIdx > 0) {
            sectionClasses.add("page-break");
            sectionClasses.add("oh5-page-break-before");
        }

        if (s.showCategory && catTitle) {
            children.push({
                kind: "banner",
                classes: new Set(["section-heading-main", "oh5-category-banner"]),
                html: `<span>${escapeHtml(catTitle)}</span>`,
            });
        }

        let currentTable = null;
        const closeTable = () => {
            currentTable = null;
        };

        const appendProfileBanner = (headingText) => {
            if (!headingText || !s.showTestHeading) return;
            closeTable();
            children.push({
                kind: "profile",
                classes: new Set(["section-heading-sub", "oh5-profile-banner"]),
                html: `<span>${escapeHtml(headingText.toUpperCase())}</span>`,
            });
        };

        const ensureTable = () => {
            if (currentTable) return currentTable;
            currentTable = { kind: "table", classes: new Set(["oh5-results-table"]), rows: [] };
            children.push(currentTable);
            return currentTable;
        };

        const appendRow = (rowNode) => {
            const table = ensureTable();
            rowNode.table = table;
            table.rows.push(rowNode);
            return rowNode;
        };

        const isBanner = (node) => node && (node.kind === "banner" || node.kind === "profile");

        // Page-break tick (Enter Result): continue on a new page from that entry
        const applyRowBreak = (node) => {
            if (!node) return;
            let target = node;
            if (target.kind === "row") {
                if (target.table.rows.indexOf(target) > 0) {
                    target.classes.add("oh5-row-break");
                    return;
                }
                target = target.table;
            }
            let idx = children.indexOf(target);
            while (idx > 0 && isBanner(children[idx - 1])) {
                idx -= 1;
                target = children[idx];
            }
            if (idx <= 0) {
                sectionClasses.add("oh5-row-break");
                return;
            }
            target.classes.add("oh5-row-break");
        };

        if (panelTitle) {
            appendProfileBanner(panelTitle);
        }

        const renderTestEntry = (test, tIdx) => {
            if (test.isInterpretation) {
                closeTable();
                const card = createCalloutCard("Clinical Interpretation", test.details || "");
                if (card) children.push(card);
                return;
            }

            if (test.isDocumented) {
                closeTable();
                children.push({
                    kind: "documented",
                    classes: new Set(["documented-content", "oh5-documented-card"]),
                    html: sanitizeRichHtml(test.testName || ""),
                });
                return;
            }

            if (Array.isArray(test.parameters) && test.parameters.length > 1) {
                const profileName = stripHtmlTags(test.Name || test.testName || "");
                if (profileName && normalizeText(profileName) !== normalizeText(panelTitle)) {
                    appendProfileBanner(profileName);
                }
                test.parameters.forEach((param, pIdx) => {
                    const paramRow = appendRow(createParameterRow({
                        catIndex: catIdx,
                        testIndex: tIdx,
                        paramIndex: pIdx,
                        title: param.Para_name || param.parameterName || param.name || "",
                        method: param.method || "",
                        value: param.value ?? param.result ?? param.defaultresult ?? "",
                        unit: param.unit || "",
                        reference: param.reference ?? param.text ?? "",
                        isSubParam: true,
                    }, ctx));
                    if (param?.pagebreak) applyRowBreak(paramRow);
                });

                if (test.remark) {
                    closeTable();
                    const c = createCalloutCard("Clinical Remark", escapeHtml(test.remark));
                    if (c) children.push(c);
                }
                if (test.details) {
                    closeTable();
                    const c = createCalloutCard("Clinical Note", test.details);
                    if (c) children.push(c);
                }
                return;
            }

            const rawName = String(test.Name || test.testName || "");
            const isExplicitParam = Boolean(test.isParameter) || /id=["']parameters["']/.test(rawName);
            const isExplicitMulti = Boolean(test.isMultiHeader);
            const hasEmptyFields =
                (test.value === null || test.value === undefined || test.value === "" || test.value === "null") &&
                !test.unit &&
                !test.reference;
            const isImplicitHeader = !isExplicitParam && !test.isDocumented && (isExplicitMulti || hasEmptyFields);

            if (isImplicitHeader) {
                const profName = stripHtmlTags(rawName);
                if (normalizeText(profName) !== normalizeText(panelTitle)) {
                    appendProfileBanner(profName);
                }
            } else {
                appendRow(createParameterRow({
                    catIndex: catIdx,
                    testIndex: tIdx,
                    title: rawName,
                    method: test.method || "",
                    value: test.value ?? test.result ?? "",
                    unit: test.unit || "",
                    reference: test.reference ?? "",
                    isSubParam: isExplicitParam,
                }, ctx));
            }

            if (test.remark) {
                closeTable();
                const c = createCalloutCard("Remark", escapeHtml(test.remark));
                if (c) children.push(c);
            }
            if (test.details && !test.isInterpretation) {
                closeTable();
                const c = createCalloutCard("Notes", test.details);
                if (c) children.push(c);
            }
        };

        let carryRowBreak = false;
        (cat.tests || []).forEach((test, tIdx) => {
            const tableBefore = currentTable;
            const rowsBefore = tableBefore ? tableBefore.rows.length : 0;
            const childrenBefore = children.length;

            renderTestEntry(test, tIdx);

            if (!carryRowBreak && !test?.pagebreak) return;
            const firstNew = (tableBefore && tableBefore.rows[rowsBefore]) || children[childrenBefore];
            if (firstNew) {
                applyRowBreak(firstNew);
                carryRowBreak = false;
            } else {
                carryRowBreak = true;
            }
        });

        [
            cat.advice ? createCalloutCard("Medical Advice", cat.advice) : null,
            cat.notes ? createCalloutCard("Technical Note", cat.notes) : null,
            cat.remarks ? createCalloutCard("Remarks", cat.remarks) : null,
            cat.interpretation ? createCalloutCard("Clinical Interpretation", cat.interpretation) : null,
        ]
            .filter(Boolean)
            .forEach((c) => {
                closeTable();
                children.push(c);
            });

        if (children.length > 0) {
            const attrs = [
                `class="${classAttr(sectionClasses)}"`,
                `data-category-name="${escapeHtml(catTitle)}"`,
                panelTitle ? `data-panel-name="${escapeHtml(panelTitle)}"` : "",
                cat.packageName ? `data-package-name="${escapeHtml(cat.packageName)}"` : "",
                `data-specimen-barcode="${escapeHtml(specimen.barcodeId || "")}"`,
                `data-specimen-type="${escapeHtml(specimen.sampleType || "")}"`,
                specimenImg ? `data-specimen-barcode-img="${escapeHtml(specimenImg)}"` : "",
            ].filter(Boolean).join(" ");
            sectionsHtml.push(`<section ${attrs}>${children.map(serializeSectionChild).join("")}</section>`);
        }
    });

    if (report.MoreDetails && stripHtmlTags(report.MoreDetails).length > 0) {
        sectionsHtml.push(`<div class="moreDetails oh5-remarks-card">
                <span class="oh5-remarks-title">Additional Findings &amp; Clinical Comments</span>
                <div class="documented-content">${sanitizeRichHtml(report.MoreDetails)}</div>
            </div>`);
    }

    sectionsHtml.push(`<div class="oh5-end-of-report">End Of Report</div>`);
    return sectionsHtml.join("");
};

/* =========================================================================
 * 5. PUBLIC API
 * ========================================================================= */

/** True when the markup was produced by the Format 5 viewer / this builder. */
const isFormat5BodyMarkup = (html) => /\boh5-(category-section|results-table|end-of-report)\b/.test(String(html || ""));
const isFormat5HeaderMarkup = (html) => /\boh5-header-card\b/.test(String(html || ""));
const isFormat5FooterMarkup = (html) => /\boh5-footer-wrap\b/.test(String(html || ""));

/** Request origin (for the QR verify link), e.g. "https://occuhealth.in". */
const resolveRequestOrigin = (req) => {
    if (!req) return String(process.env.BASE_URL || process.env.FRONTEND_URL || "").replace(/\/+$/, "");
    const headerOrigin = String(req.headers?.origin || "").trim();
    if (/^https?:\/\//i.test(headerOrigin)) return headerOrigin.replace(/\/+$/, "");

    const forwardedProto = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim();
    const forwardedHost = String(req.headers?.["x-forwarded-host"] || "").split(",")[0].trim();
    const host = forwardedHost || String(req.headers?.host || "").trim();
    if (host) return `${forwardedProto || req.protocol || "https"}://${host}`;

    return String(process.env.BASE_URL || process.env.FRONTEND_URL || "").replace(/\/+$/, "");
};

const findReportDoc = async ({ reportId, bookingId, tenantId }) => {
    const tenantFilter = tenantId ? { tenantId } : {};
    if (reportId && mongoose.Types.ObjectId.isValid(String(reportId))) {
        const byId = await reports.findOne({ _id: reportId, ...tenantFilter }).lean()
            || await reports.findOne({ _id: reportId }).lean();
        if (byId) return byId;
    }
    if (bookingId) {
        return await reports.findOne({ bookingId, ...tenantFilter }).lean()
            || await reports.findOne({ bookingId }).lean();
    }
    return null;
};

/**
 * Builds the full Format 5 snapshot `{ header, htmlContent, footer }` for a report,
 * exactly like the Format 5 viewer page does in the browser.
 */
const buildFormat5SnapshotFromReport = async ({ reportDoc, origin = "", format = "reportFormat5" }) => {
    if (!reportDoc) return null;

    const tenantId = reportDoc.tenantId || null;
    const tenantFilter = tenantId ? { tenantId } : {};

    const [bookingDoc, barcodeDoc, reportCustomization, tenantDefaults, tenantDoc] = await Promise.all([
        newBooking.findOne({ bookingId: reportDoc.bookingId, ...tenantFilter }).select("tableData testIds").lean(),
        acceptedBarcode.findOne({ bookingId: reportDoc.bookingId, ...tenantFilter }, { barcodes: 1 }).lean(),
        customization.findOne({ reportId: reportDoc._id, ...tenantFilter }).lean(),
        tenantId ? defaultpdfsetting.findOne({ tenantId }).lean() : null,
        tenantId ? Tenant.findById(tenantId).select("modelType").lean() : null,
    ]);

    const investigationShortNames = await resolveInvestigationShortNames({
        Report: reportDoc,
        bookingDoc,
        tenantId,
    });

    // Same shape the viewer works with (ReportData + getbooking responses)
    const report = {
        ...reportDoc,
        bookingTableData: bookingDoc?.tableData || [],
        investigationShortNames,
    };
    const bookingData = {
        tableData: bookingDoc?.tableData || [],
        acceptedbarcode: (barcodeDoc?.barcodes || []).map((b) => b?.barcode).filter(Boolean),
    };

    const ps = { ...(reportCustomization || {}), ...(tenantDefaults || {}) };
    const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== "");
    const settings = {
        HighLow: parseBool(pick(ps.HighLow), true),
        HLinred: parseBool(pick(ps.HLinred), true),
        showCategory: parseBool(pick(ps.showCategory), true),
        showTestHeading: parseBool(pick(ps.showTestHeading), true),
    };

    const cleanOrigin = String(origin || "").replace(/\/+$/, "");
    const qrLink = cleanOrigin
        ? `${cleanOrigin}/pages/pages/download_reports.html?value=${encodeURIComponent(String(report._id))}&id=${encodeURIComponent(String(tenantId || ""))}&format=${encodeURIComponent(format || "reportFormat5")}`
        : "";
    const qrDataUrl = await generateQrDataUrl(qrLink);

    return {
        ...composeFormat5Snapshot({
            report,
            bookingData,
            settings,
            isLayerOneTenant: tenantDoc?.modelType === "1layer",
            qrDataUrl,
        }),
        reportId: report._id,
        bookingId: report.bookingId,
        tenantId,
    };
};

/**
 * Pure (no DB) part: report + booking data + settings => Format 5 `{ header, htmlContent, footer }`.
 */
const composeFormat5Snapshot = ({ report, bookingData, settings, isLayerOneTenant = false, qrDataUrl = "" }) => {
    // Specimen barcodes: primary + per category + every known specimen
    const allSpecimens = collectAllSpecimenEntries(report, bookingData);
    const primarySpecimen =
        Array.isArray(report.CategoryAndTest) && report.CategoryAndTest.length
            ? resolveSpecimenForCategory(report.CategoryAndTest[0], report, bookingData)
            : (allSpecimens.find((e) => e.barcodeId) || { barcodeId: String(report.bookingId || ""), sampleType: "" });

    const barcodeNumbers = new Set();
    if (primarySpecimen.barcodeId) barcodeNumbers.add(primarySpecimen.barcodeId);
    (report.CategoryAndTest || []).forEach((cat) => {
        const spec = resolveSpecimenForCategory(cat, report, bookingData);
        if (spec?.barcodeId) barcodeNumbers.add(spec.barcodeId);
    });
    allSpecimens.forEach((e) => {
        if (e.barcodeId) barcodeNumbers.add(e.barcodeId);
    });

    const barcodeMap = new Map();
    barcodeNumbers.forEach((num) => {
        const img = generateBarcodeDataUrl(num);
        if (img) barcodeMap.set(num, img);
    });

    const ctx = {
        settings,
        bookingData,
        barcodeMap,
        patientGender: report.gender,
    };

    return {
        header: buildHeaderHtml(report, primarySpecimen, barcodeMap, isLayerOneTenant),
        htmlContent: buildBodyHtml(report, ctx),
        footer: buildFooterHtml(qrDataUrl),
    };
};

/**
 * Makes sure the Format 5 PDF engine receives Format 5 markup.
 * - Saved/sent markup already Format 5 => returned untouched (keeps admin inline edits).
 * - Otherwise (bulk booking legacy markup, empty snapshot, ...) => rebuilt from the
 *   report data and persisted, so the next download is instant and identical.
 */
const ensureFormat5Snapshot = async ({
    htmlContent = "",
    header = "",
    footer = "",
    reportId = "",
    bookingId = "",
    tenantId = "",
    origin = "",
    format = "reportFormat5",
    persist = true,
} = {}) => {
    const bodyOk = isFormat5BodyMarkup(htmlContent);
    const headerOk = isFormat5HeaderMarkup(header);
    if (bodyOk && headerOk) {
        return { htmlContent, header, footer, rebuilt: false };
    }

    try {
        const reportDoc = await findReportDoc({ reportId, bookingId, tenantId });
        if (!reportDoc || !Array.isArray(reportDoc.CategoryAndTest) || reportDoc.CategoryAndTest.length === 0) {
            return { htmlContent, header, footer, rebuilt: false };
        }

        const snapshot = await buildFormat5SnapshotFromReport({ reportDoc, origin, format });
        if (!snapshot) return { htmlContent, header, footer, rebuilt: false };

        // Keep a valid saved Format 5 body (it may carry admin inline edits); only fill what's missing
        const next = {
            htmlContent: bodyOk ? htmlContent : snapshot.htmlContent,
            header: headerOk ? header : snapshot.header,
            footer: isFormat5FooterMarkup(footer) ? footer : snapshot.footer,
        };

        if (persist) {
            const resolvedTenantId = snapshot.tenantId || tenantId || null;
            const identity = [{ reportId: snapshot.reportId }];
            if (snapshot.bookingId) identity.push({ bookingId: snapshot.bookingId });
            try {
                await customization.findOneAndUpdate(
                    { ...(resolvedTenantId ? { tenantId: resolvedTenantId } : {}), $or: identity },
                    {
                        ...(resolvedTenantId ? { tenantId: resolvedTenantId } : {}),
                        reportId: snapshot.reportId,
                        bookingId: snapshot.bookingId,
                        htmlContent: next.htmlContent,
                        header: next.header,
                        footer: next.footer,
                        cssContent: "",
                        format,
                        updatedAt: new Date(),
                    },
                    { upsert: true }
                );
            } catch (persistErr) {
                console.warn("[Format5 Snapshot] Could not persist rebuilt snapshot:", persistErr?.message || persistErr);
            }
        }

        return { ...next, rebuilt: true };
    } catch (err) {
        console.error("[Format5 Snapshot] Rebuild failed, using provided markup:", err);
        return { htmlContent, header, footer, rebuilt: false };
    }
};

export {
    ensureFormat5Snapshot,
    buildFormat5SnapshotFromReport,
    composeFormat5Snapshot,
    isFormat5BodyMarkup,
    isFormat5HeaderMarkup,
    resolveRequestOrigin,
    evaluateReferenceFlag,
};
