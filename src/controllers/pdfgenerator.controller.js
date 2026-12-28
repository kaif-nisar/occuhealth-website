import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import puppeteer from 'puppeteer-core';
import chromium from '@sparticuz/chromium';
import PQueue from 'p-queue';
import fetch from 'node-fetch'; // Import node-fetch to handle fetching images
import { fileURLToPath } from 'url'; // Import fileURLToPath for ES Modules
import { PDFDocument } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { customization } from '../models/printsetting.model.js';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { invoices } from '../models/invoicepdf.model.js';
import { certificates } from '../models/certificate.model.js';
import { defaultpdfsetting } from '../models/defaultpdfsettings.model.js';
import { reports } from '../models/reportData.model.js';
import { Template } from '../models/template.model.js';
import { mergePdfWithBookingAttachments } from '../utils/pdfAttachmentMerger.js';
import { recordReportPrintAudit, recordReportPrintAuditForMany } from '../services/reportPrintAudit.service.js';
import { User } from '../models/user.model.js';
import { isAdminActor } from '../services/bookingFinance.service.js';
import { resolveNablLogoForReport, applyNablLogoToPdf } from '../utils/nablLogoHelper.js';
import { loadLetterheadImage, resolveUsableLetterhead } from '../utils/letterheadImage.js';
import { sanitizeNablSettings } from '../services/nablLogoSettings.service.js';
import {
    resolveFranchiseLetterheadForReport,
    getFranchiseLetterheadByFranchisee,
    getFranchiseLayoutOverrides
} from '../services/franchiseLetterhead.service.js';
import {
    generateReportFormat5Pdf,
    generateReportFormat5PdfBuffer
} from './reportFormat5Pdf.controller.js';
import { ensureFormat5Snapshot, resolveRequestOrigin, isFormat5BodyMarkup } from '../services/reportFormat5Snapshot.service.js';
import { newBooking as BookingModel } from '../models/NewBooking.model.js';
import { Package } from '../models/addPackage.model.js';

// Shared dependency bundle injected into standalone Format 5 PDF controller
const getFormat5PdfDeps = () => ({
    withQueuedPdfPage,
    waitForPdfDocumentReady,
    renderPdfWithFallback,
    inlinePdfHtmlSegments,
    flattenPdfToSecureBuffer,
    addBackgroundToPdf,
    buildPdfFilename,
    finitePdfNumber,
    parseBooleanSetting,
    enforceSecureReportPdf,
    sanitizeNablSettings,
    resolveNablLogoForReport,
    applyNablLogoToPdf,
    mergePdfWithBookingAttachments,
    customization,
    reports,
    defaultpdfsetting,
});

// Fix for __dirname in ES modules
const __filename = fileURLToPath(import.meta.url);
const securePdfStandardFontDataUrl = `${path.resolve(path.dirname(__filename), '../../node_modules/pdfjs-dist/standard_fonts').replace(/\\/g, '/')}/`;
const securePdfRenderScale = Math.min(2.25, Math.max(1.5, Number.parseFloat(process.env.PDF_SECURE_RENDER_SCALE || '1.85')));
const securePdfImageFormat = (process.env.PDF_SECURE_IMAGE_FORMAT || 'png').toLowerCase();
const securePdfJpegQuality = Math.min(1, Math.max(0.9, Number.parseFloat(process.env.PDF_SECURE_JPEG_QUALITY || '1')));
const enforceSecureReportPdf = (process.env.ENFORCE_SECURE_REPORT_PDF || 'false').toLowerCase() === 'true';
const pdfContentLoadTimeout = Number.parseInt(process.env.PDF_CONTENT_LOAD_TIMEOUT_MS || '45000', 10);
const pdfBrowserLaunchTimeout = Number.parseInt(process.env.PDF_BROWSER_LAUNCH_TIMEOUT_MS || '45000', 10);
const pdfRenderTaskTimeout = Number.parseInt(process.env.PDF_RENDER_TASK_TIMEOUT_MS || '120000', 10);
const pdfQueueConcurrency = Math.max(1, Number.parseInt(process.env.PDF_QUEUE_CONCURRENCY || '2', 10));
const pdfMemoryCleanupThresholdMb = Math.max(128, Number.parseInt(process.env.PDF_MEMORY_CLEANUP_THRESHOLD_MB || '512', 10));
const pdfPageViewport = {
    width: Number.parseInt(process.env.PDF_PAGE_VIEWPORT_WIDTH || '794', 10),
    height: Number.parseInt(process.env.PDF_PAGE_VIEWPORT_HEIGHT || '1123', 10),
    deviceScaleFactor: Number.parseInt(process.env.PDF_PAGE_DEVICE_SCALE_FACTOR || '1', 10),
};

const pdfRenderQueue = new PQueue({
    concurrency: pdfQueueConcurrency,
    autoStart: true
});

let sharedBrowser = null;
let sharedBrowserPromise = null;
let browserShutdownHooksRegistered = false;

const getTenantIdFromUser = (user) => {
    return user?.tenantId?._id || user?.tenantId || user?.createdBy?.tenantId?._id || user?.createdBy?.tenantId || null;
};

const getPuppeteerLaunchOptions = async () => {
    // Prefer a configured/system browser on VPS hosts. The @sparticuz/chromium
    // package currently resolves an x86-64 binary in this deployment, while
    // AWS Graviton VPS instances use ARM64 (aarch64).
    const configuredExecutablePath = process.env.PUPPETEER_EXECUTABLE_PATH || process.env.CHROME_BIN;
    const windowsChromePaths = [
        configuredExecutablePath,
        process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    ].filter(Boolean);
    const linuxChromePaths = [
        configuredExecutablePath,
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/google-chrome',
    ].filter(Boolean);
    const localWindowsExecutablePath = windowsChromePaths.find((candidate) => fs.existsSync(candidate));
    const systemLinuxExecutablePath = linuxChromePaths.find((candidate) => fs.existsSync(candidate));
    const isLocalWindows = process.platform === 'win32' && Boolean(localWindowsExecutablePath);
    const isSystemLinux = process.platform === 'linux' && Boolean(systemLinuxExecutablePath);
    const executablePath = isLocalWindows
        ? localWindowsExecutablePath
        : isSystemLinux
            ? systemLinuxExecutablePath
            : await chromium.executablePath();

    return {
        args: [
            ...(isLocalWindows || isSystemLinux ? [] : chromium.args),
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--no-zygote",
            "--disable-background-networking",
            "--disable-background-timer-throttling",
            "--disable-breakpad",
            "--disable-component-update",
            "--disable-domain-reliability",
            "--disable-extensions",
            "--disable-features=AudioServiceOutOfProcess,IsolateOrigins,site-per-process",
            "--disable-renderer-backgrounding",
            "--disable-sync",
            "--metrics-recording-only",
            "--mute-audio",
            "--no-first-run",
            "--password-store=basic",
            "--use-mock-keychain",
            "--font-render-hinting=none"
        ],
        defaultViewport: chromium.defaultViewport,
        executablePath,
        headless: isLocalWindows || isSystemLinux ? 'new' : (chromium.headless || 'shell'),
        timeout: pdfBrowserLaunchTimeout,
        protocolTimeout: Number.parseInt(process.env.PDF_PROTOCOL_TIMEOUT_MS || '120000', 10),
    };
};

const runWithTimeout = async (task, timeoutMs, label) => {
    let timer;

    try {
        return await Promise.race([
            task(),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error(`${label} timed out after ${timeoutMs}ms`));
                }, timeoutMs);
                timer.unref?.();
            })
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
};

const maybeRunPdfMemoryCleanup = () => {
    const used = process.memoryUsage();
    if (global.gc && used.heapUsed > pdfMemoryCleanupThresholdMb * 1024 * 1024) {
        global.gc();
    }
};

const updatePdfMetrics = (partialMetrics = {}) => {
    if (!global.performanceMetrics?.pdf) {
        return;
    }

    global.performanceMetrics.pdf = {
        ...global.performanceMetrics.pdf,
        ...partialMetrics,
        queueDepth: pdfRenderQueue.size + pdfRenderQueue.pending,
    };
};

const normalizePdfMarkup = (value) => String(value ?? "").trim();
const hasPdfMarkup = (value) => normalizePdfMarkup(value).length > 0;
const finitePdfNumber = (value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};
const parseBooleanSetting = (val, fallback = true) => {
    if (val === undefined || val === null || val === "") return fallback;
    if (val === false || val === "false") return false;
    if (val === true || val === "true") return true;
    return fallback;
};

// The report PDF format belongs to the lab: superAdmin assigns `pdfFormat` on the tenant
// admin account only. Franchisee / sub-franchisee accounts keep the schema default
// ("reportFormat"), so resolving the format from the requesting user rendered the lab's
// Format 5 reports with the legacy engine for them (broken barcode / images / layout).
const resolveLabPdfFormat = async (user, tenantId) => {
    if (user?.role === "admin" && user?.pdfFormat) return user.pdfFormat;

    const populatedLabAdmin = user?.tenantId?.adminDetails?.userId;
    if (populatedLabAdmin?.pdfFormat) return populatedLabAdmin.pdfFormat;

    const tid = tenantId || getTenantIdFromUser(user);
    if (tid && mongoose.Types.ObjectId.isValid(String(tid))) {
        try {
            const labAdmin = await User.findOne({ tenantId: tid, role: "admin" }).select("pdfFormat").lean();
            if (labAdmin?.pdfFormat) return labAdmin.pdfFormat;
        } catch (err) {
            console.warn("[pdf] Could not resolve the lab's PDF format:", err?.message || err);
        }
    }

    return user?.createdBy?.pdfFormat || user?.pdfFormat || "";
};

// NABL logo is the lab's accreditation. Resolve it through the lab context (admin / staff)
// so every role gets the same logo the admin sees on the Format 5 page.
const getLabNablUserContext = (user) => (user?.role === "admin" || user?.role === "staff" ? user : null);

// Format 5 page defaults — keep in sync with hydratePrintSettings() in
// private/pages/pages/reportFormat5.js.
const FORMAT5_SETTING_DEFAULTS = Object.freeze({
    headermargin: 2.8,
    footermargin: 1,
    marginLeft: 0,
    marginRight: 0,
    headerContentGap: 0.7,
    selectedFontSize: 10.5,
    RowSpacing: 1,
    HighLow: true,
    HLinred: true,
    BoldRow: false,
    showCategory: true,
    showTestHeading: true,
});

const isProvidedPdfSetting = (value) =>
    value !== undefined && value !== null && !(typeof value === "string" && value.trim() === "");

// Format 5 render settings with the Format 5 page's own priority: an explicit request value
// (the page always sends its live settings) > tenant default settings > the report's saved
// customization > Format 5 page defaults. A request that only names the report (All Reports,
// merge, QR) therefore renders exactly what the lab sees on the Format 5 page.
const resolveFormat5RenderSettings = ({ body = {}, defaultSettings = null, customizationDoc = null } = {}) => {
    const pick = (key) => {
        for (const value of [body?.[key], defaultSettings?.[key], customizationDoc?.[key]]) {
            if (isProvidedPdfSetting(value)) return value;
        }
        return FORMAT5_SETTING_DEFAULTS[key];
    };
    const d = FORMAT5_SETTING_DEFAULTS;

    return {
        headermargin: String(finitePdfNumber(pick("headermargin"), d.headermargin, { min: 0, max: 10 })),
        footermargin: String(finitePdfNumber(pick("footermargin"), d.footermargin, { min: 0, max: 6 })),
        marginLeft: String(finitePdfNumber(pick("marginLeft"), d.marginLeft, { min: 0, max: 4 })),
        marginRight: String(finitePdfNumber(pick("marginRight"), d.marginRight, { min: 0, max: 4 })),
        headerContentGap: finitePdfNumber(pick("headerContentGap"), d.headerContentGap, { min: 0.1, max: 10 }),
        selectedFontSize: finitePdfNumber(pick("selectedFontSize"), d.selectedFontSize, { min: 8, max: 18 }),
        RowSpacing: finitePdfNumber(pick("RowSpacing"), d.RowSpacing, { min: 0, max: 12 }),
        HighLow: parseBooleanSetting(pick("HighLow"), d.HighLow),
        HLinred: parseBooleanSetting(pick("HLinred"), d.HLinred),
        BoldRow: parseBooleanSetting(pick("BoldRow"), d.BoldRow),
        showCategory: parseBooleanSetting(pick("showCategory"), d.showCategory),
        showTestHeading: parseBooleanSetting(pick("showTestHeading"), d.showTestHeading),
        showInvest: true,
    };
};

// NABL logo placement: request values (print-settings preview) > tenant defaults > built-ins.
const buildNablSettings = (body = {}, defaultSettings = null) => ({
    nablLogoWidth: body?.nablLogoWidth !== undefined ? Number(body.nablLogoWidth) : (defaultSettings?.nablLogoWidth ?? 30),
    nablLogoHeight: body?.nablLogoHeight !== undefined ? Number(body.nablLogoHeight) : (defaultSettings?.nablLogoHeight ?? 18),
    nablLogoX: body?.nablLogoX !== undefined ? Number(body.nablLogoX) : (defaultSettings?.nablLogoX ?? 170),
    nablLogoY: body?.nablLogoY !== undefined ? Number(body.nablLogoY) : (defaultSettings?.nablLogoY ?? 5),
    nablLogoPosition: body?.nablLogoPosition || defaultSettings?.nablLogoPosition || 'top-right',
    nablLogoPageOption: body?.nablLogoPageOption || defaultSettings?.nablLogoPageOption || 'all-pages',
    nablLogoVisible: body?.nablLogoVisible !== undefined ? Boolean(body.nablLogoVisible) : (defaultSettings?.nablLogoVisible ?? true),
});

// Full-report page breaks: with "categorized PDF" every top-level section after the first
// starts on a new page, otherwise none does.
const normalizeSectionPageBreaks = (html, categorizedPDF) => {
    if (!html) return html;
    const sanitized = sanitizePdfHtmlContent(html);
    try {
        const $ = cheerio.load(sanitized, null, false);
        const sections = $('.section').filter((_, el) => isTopLevelPdfSection($(el)));
        if (sections.length === 0) return sanitized;
        sections.each((idx, secEl) => {
            const $s = $(secEl);
            if (categorizedPDF && idx > 0) $s.addClass('page-break');
            else $s.removeClass('page-break');
        });
        return $.html();
    } catch (normErr) {
        console.warn('Could not normalize report page breaks:', normErr);
        return sanitized;
    }
};

// Selective download: a package is picked by its booking name, but the report only carries
// the package's panels / tests. Expand it so the selection keeps the right sections.
const expandPackageSelection = async ({ packages = [], tenantId, bookingId } = {}) => {
    const names = (Array.isArray(packages) ? packages : [])
        .map((p) => String(typeof p === "object" ? (p?.name || p?.title || "") : p).trim())
        .filter(Boolean);
    if (!names.length) return { panels: [], tests: [] };

    try {
        const tenantFilter = tenantId && mongoose.Types.ObjectId.isValid(String(tenantId)) ? { tenantId } : {};
        const wanted = new Set(names.map((n) => n.toLowerCase()));
        const packageIds = [];

        if (bookingId) {
            const booking = await BookingModel.findOne({ bookingId, ...tenantFilter }).select("tableData").lean();
            (booking?.tableData || []).forEach((row) => {
                if (!wanted.has(String(row?.testName || "").trim().toLowerCase())) return;
                (row?.ids || []).forEach((idObj) => {
                    if (idObj?.collectionName === "Package" && mongoose.Types.ObjectId.isValid(String(idObj?.id))) {
                        packageIds.push(idObj.id);
                    }
                });
            });
        }

        let packageDocs = packageIds.length
            ? await Package.find({ _id: { $in: packageIds } }).select("testname pannelname").lean()
            : [];
        if (!packageDocs.length) {
            packageDocs = await Package.find({ packageName: { $in: names }, ...tenantFilter }).select("testname pannelname").lean();
        }

        const unique = (list) => Array.from(new Set(list.map((v) => String(v || "").trim()).filter(Boolean)));
        return {
            panels: unique(packageDocs.flatMap((doc) => doc?.pannelname || [])),
            tests: unique(packageDocs.flatMap((doc) => doc?.testname || [])),
        };
    } catch (err) {
        console.warn("[pdf] Could not expand selected packages:", err?.message || err);
        return { panels: [], tests: [] };
    }
};

const closeBrowserSafely = async (browser) => {
    if (!browser) {
        return;
    }

    try {
        await browser.close();
    } catch (closeError) {
        console.error('Error closing Puppeteer browser:', closeError.message);
    }
};

const closePageSafely = async (page) => {
    if (!page || page.isClosed()) {
        return;
    }

    try {
        await page.close({ runBeforeUnload: false });
    } catch (closeError) {
        console.error('Error closing Puppeteer page:', closeError.message);
    }
};

const registerBrowserShutdownHooks = () => {
    if (browserShutdownHooksRegistered) {
        return;
    }

    browserShutdownHooksRegistered = true;

    const shutdown = () => {
        closeBrowserSafely(sharedBrowser).finally(() => {
            sharedBrowser = null;
            sharedBrowserPromise = null;
        });
    };

    process.once('beforeExit', shutdown);
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.once('disconnect', shutdown);
};

const getSharedBrowser = async () => {
    if (sharedBrowser?.connected) {
        return sharedBrowser;
    }

    if (!sharedBrowserPromise) {
        sharedBrowserPromise = getPuppeteerLaunchOptions()
            .then((launchOptions) => puppeteer.launch(launchOptions))
            .then((browser) => {
                sharedBrowser = browser;
                registerBrowserShutdownHooks();
                browser.on('disconnected', () => {
                    sharedBrowser = null;
                    sharedBrowserPromise = null;
                });
                return browser;
            })
            .catch((error) => {
                sharedBrowser = null;
                sharedBrowserPromise = null;
                throw error;
            });
    }

    return sharedBrowserPromise;
};

const withQueuedPdfPage = async (label, task) => {
    const queueEnqueueTime = Date.now();
    updatePdfMetrics();

    return await pdfRenderQueue.add(async () => {
        let page;
        try {
            updatePdfMetrics({
                lastQueueWaitMs: Date.now() - queueEnqueueTime,
            });

            return await runWithTimeout(async () => {
                const browser = await getSharedBrowser();
                page = await browser.newPage();
                await page.setRequestInterception(true);
                page.on('request', (request) => {
                    const resourceType = request.resourceType();
                    const url = request.url();
                    if (resourceType === 'font' || /google-analytics|googletagmanager|doubleclick/i.test(url)) {
                        request.abort().catch(() => { });
                    } else {
                        request.continue().catch(() => { });
                    }
                });
                await page.setDefaultNavigationTimeout(pdfContentLoadTimeout);
                await page.setDefaultTimeout(pdfContentLoadTimeout);
                await page.setCacheEnabled(false);
                await page.setViewport(pdfPageViewport);
                return await task(page);
            }, pdfRenderTaskTimeout, label);
        } catch (error) {
            const isTimeout = /timed out/i.test(error.message || "");
            updatePdfMetrics({
                failures: (global.performanceMetrics?.pdf?.failures || 0) + 1,
                timeouts: isTimeout ? (global.performanceMetrics?.pdf?.timeouts || 0) + 1 : (global.performanceMetrics?.pdf?.timeouts || 0),
            });
            throw error;
        } finally {
            await closePageSafely(page);
            maybeRunPdfMemoryCleanup();
            updatePdfMetrics();
        }
    });
};

const waitForPdfDocumentReady = async (page) => {
    await page.setDefaultNavigationTimeout(pdfContentLoadTimeout);
    await page.setDefaultTimeout(pdfContentLoadTimeout);
    await page.emulateMediaType('screen');
    await page.evaluate(async () => {
        if (document.fonts?.ready) {
            await document.fonts.ready;
        }
        await Promise.all(Array.from(document.images).map(async (image) => {
            if (!image.complete) {
                await new Promise((resolve) => {
                    image.addEventListener('load', resolve, { once: true });
                    image.addEventListener('error', resolve, { once: true });
                });
            }
            if (image.decode) {
                try {
                    await image.decode();
                } catch (_) {
                    // A failed image should not block the rest of the invoice.
                }
            }
        }));
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    });
};

// Chromium's PDF header/footer API accepts an HTML fragment, not a complete
// document. Complete html/head/body wrappers and remote @import rules can make
// Page.printToPDF fail even when the report itself is valid.
const normalizePdfTemplate = (template) => String(template ?? '')
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<\/?(?:html|head|body)(?:\s[^>]*)?>/gi, '')
    .replace(/@import\s+url\([^;]+;\s*/gi, '')
    .trim();

const renderPdfWithFallback = async (page, options, label = 'PDF') => {
    const safeOptions = {
        ...options,
        headerTemplate: normalizePdfTemplate(options.headerTemplate),
        footerTemplate: normalizePdfTemplate(options.footerTemplate),
    };

    try {
        return await page.pdf(safeOptions);
    } catch (error) {
        const message = String(error?.message || error);
        if (!/Page\.printToPDF|Printing failed/i.test(message)) {
            throw error;
        }

        // Chromium may reject a header/footer template even though the document
        // itself is printable. Retry once with a conservative page configuration
        // so report download still works instead of returning a 500 response.
        console.warn(`${label}: printToPDF failed; retrying without header/footer`, message);
        await page.emulateMediaType('screen');
        return await page.pdf({
            format: 'A4',
            printBackground: true,
            preferCSSPageSize: false,
            displayHeaderFooter: false,
            margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' },
        });
    }
};

const inlinePdfHtmlSegments = async ({ htmlContent = "", header = "", footer = "" }) => {
    const [inlinedHtmlContent, inlinedHeader, inlinedFooter] = await Promise.all([
        convertImagesInHtmlToBase64(htmlContent),
        convertImagesInHtmlToBase64(header),
        convertImagesInHtmlToBase64(footer)
    ]);

    return {
        htmlContent: inlinedHtmlContent,
        header: inlinedHeader,
        footer: inlinedFooter
    };
};

const flattenPdfToSecureBuffer = async (inputPdfBuffer) => {
    if (!inputPdfBuffer?.length) {
        throw new Error('Input PDF buffer is empty');
    }

    const sourceBytes = inputPdfBuffer instanceof Uint8Array
        ? inputPdfBuffer
        : new Uint8Array(inputPdfBuffer);

    const loadingTask = pdfjsLib.getDocument({
        data: sourceBytes,
        disableWorker: true,
        isEvalSupported: false,
        useSystemFonts: false,
        useWorkerFetch: false,
        standardFontDataUrl: securePdfStandardFontDataUrl,
    });

    const flattenStart = Date.now();
    const sourcePdf = await loadingTask.promise;
    const flattenedPdf = await PDFDocument.create();
    const useJpeg = securePdfImageFormat === 'jpg' || securePdfImageFormat === 'jpeg';

    for (let pageNumber = 1; pageNumber <= sourcePdf.numPages; pageNumber++) {
        const sourcePage = await sourcePdf.getPage(pageNumber);
        const baseViewport = sourcePage.getViewport({ scale: 1 });
        const renderViewport = sourcePage.getViewport({ scale: securePdfRenderScale });

        const canvas = createCanvas(
            Math.ceil(renderViewport.width),
            Math.ceil(renderViewport.height)
        );
        const context = canvas.getContext('2d');
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = 'high';
        context.textRendering = 'geometricPrecision';

        await sourcePage.render({
            canvasContext: context,
            viewport: renderViewport,
        }).promise;

        const imageBuffer = useJpeg
            ? canvas.toBuffer('image/jpeg', { quality: securePdfJpegQuality, progressive: false, chromaSubsampling: false })
            : canvas.toBuffer('image/png');

        const embeddedImage = useJpeg
            ? await flattenedPdf.embedJpg(imageBuffer)
            : await flattenedPdf.embedPng(imageBuffer);

        const flattenedPage = flattenedPdf.addPage([baseViewport.width, baseViewport.height]);
        flattenedPage.drawImage(embeddedImage, {
            x: 0,
            y: 0,
            width: baseViewport.width,
            height: baseViewport.height,
        });

        canvas.width = 0;
        canvas.height = 0;
    }

    const flattenedBuffer = Buffer.from(await flattenedPdf.save());
    updatePdfMetrics({
        lastFlattenMs: Date.now() - flattenStart,
        lastPdfSizeBytes: flattenedBuffer.length,
    });
    return flattenedBuffer;
};

// second try=====================================================================

const adjustPdfMargins = async (pdfBuffer, marginRight, marginLeft) => {
    // Parse margins with default value
    marginRight = marginRight || 0;
    marginLeft = marginLeft || 0;

    if (marginRight === 0 && marginLeft === 0) {
        return pdfBuffer;
    }


    const pdfDoc = await PDFDocument.load(pdfBuffer);
    const pages = pdfDoc.getPages();

    for (const page of pages) {
        const { width, height } = page.getSize();

        // Calculate the new dimensions
        const newWidth = width - marginLeft - marginRight;
        const scaleFactor = newWidth / width;

        if (newWidth <= 0) {
            throw new Error("Margins are too large for the page width!");
        }

        // Scale content proportionally
        page.scaleContent(scaleFactor, scaleFactor);

        // Translate content to respect margins
        const translateX = marginLeft;
        const translateY = (height - height * scaleFactor) / 2; // Center vertically
        page.translateContent(translateX, translateY);

    }

    // Save the adjusted PDF
    const modifiedPdfBuffer = await pdfDoc.save();
    return modifiedPdfBuffer;
};


// Stamps the letterhead behind every page. The image is loaded by loadLetterheadImage, which
// also takes WebP / AVIF / GIF / BMP / SVG letterheads (pdf-lib alone embeds only JPEG and PNG).
// strict: the PDF must carry the letterhead (report QR download), so a letterhead that cannot
// be applied throws instead of handing out the report without it.
const addBackgroundToPdf = async (inputPdfBuffer, backgroundImageUrl, { strict = false } = {}) => {

    if (!inputPdfBuffer) {
        console.error('Input PDF buffer is null or undefined');
        return null;
    }

    if (!String(backgroundImageUrl || '').trim()) {
        if (strict) throw new Error('Letterhead is required but no letterhead image was given.');
        return inputPdfBuffer;
    }

    try {
        const letterhead = await loadLetterheadImage(backgroundImageUrl);
        if (!letterhead) {
            throw new Error('the letterhead image could not be loaded');
        }

        const inputPdfDoc = await PDFDocument.load(inputPdfBuffer);
        const outputPdfDoc = await PDFDocument.create();

        const backgroundImage = letterhead.kind === 'jpg'
            ? await outputPdfDoc.embedJpg(letterhead.bytes)
            : await outputPdfDoc.embedPng(letterhead.bytes);

        const pages = inputPdfDoc.getPages();
        const pageWidth = pages[0].getWidth();
        const pageHeight = pages[0].getHeight();

        for (let i = 0; i < pages.length; i++) {
            const newPage = outputPdfDoc.addPage([pageWidth, pageHeight]);

            newPage.drawImage(backgroundImage, {
                x: 0,
                y: 0,
                width: pageWidth,
                height: pageHeight,
            });

            // Copy the current page from the input PDF
            const [copiedPage] = await outputPdfDoc.embedPages([pages[i]]);
            if (!copiedPage) {
                throw new Error(`page ${i + 1} could not be copied`);
            }

            newPage.drawPage(copiedPage, {
                x: 0,
                y: 0,
                width: pageWidth,
                height: pageHeight,
            });
        }

        const pdfBytes = await outputPdfDoc.save();
        return pdfBytes;
    } catch (error) {
        const reason = error?.message || String(error);
        if (strict) {
            throw new Error(`Letterhead could not be applied: ${reason}`);
        }
        console.error('Error adding background to PDF, falling back to input buffer:', reason);
        return inputPdfBuffer;
    }
};

// Function to convert image URL to Base64
const convertImageToBase64 = async (imageUrl) => {
    try {
        const response = await axios.get(imageUrl, { responseType: 'arraybuffer' });
        const buffer = Buffer.from(response.data, 'binary');
        return buffer.toString('base64');
    } catch (error) {
        console.error('Error fetching image:', error.message || error);
        return null;
    }
};

const pdfImageCache = new Map();

// Function to process HTML and convert all images to Base64
const convertImagesInHtmlToBase64 = async (htmlContent) => {
    const $ = cheerio.load(htmlContent);
    const images = $('img');  // Select all <img> tags

    await Promise.all(Array.from(images).map(async (image) => {
        const img = $(image);
        const imageUrl = img.attr('src');  // Get the 'src' attribute of the image

        if (imageUrl && !imageUrl.startsWith('data:image')) {
            let conversion = pdfImageCache.get(imageUrl);
            if (!conversion) {
                conversion = convertImageToBase64(imageUrl);
                pdfImageCache.set(imageUrl, conversion);
            }
            const base64Image = await conversion;
            if (base64Image) {
                img.attr('src', `data:image/png;base64,${base64Image}`);
            }
        }
    }));

    // Return updated HTML with Base64 images
    return $.html();
};

const resolveUserPdfContext = async ({ value1, bookingId, tenantId }) => {
    const reportSelect = 'tenantId bookingId patientName categorizedPDF';
    let reportContext = null;
    const tenantFilter = tenantId ? { tenantId } : {};

    if (bookingId) {
        reportContext = await reports.findOne({ bookingId, ...tenantFilter }).select(reportSelect).lean();
    }

    if (!reportContext && value1 && mongoose.Types.ObjectId.isValid(value1)) {
        reportContext = await reports.findOne({ _id: value1, ...tenantFilter }).select(reportSelect).lean();
    }

    if (!reportContext && value1) {
        reportContext = await reports.findOne({ bookingId: value1, ...tenantFilter }).select(reportSelect).lean();
    }

    return {
        reportContext,
        resolvedReportId: reportContext?._id || value1 || "",
        resolvedTenantId: tenantId || reportContext?.tenantId || "",
        resolvedBookingId: bookingId || reportContext?.bookingId || value1 || "",
        resolvedPatientName: reportContext?.patientName || "",
        categorizedPDF: Boolean(reportContext?.categorizedPDF),
    };
};

// Patient name se safe PDF filename banane wala helper
const buildPdfFilename = (patientName, bookingId) => {
    const name = String(patientName || 'Patient').trim();
    const safe = name.replace(/[\/\\?%*:|"<>]/g, '').replace(/\s+/g, '_') || 'Patient';
    const today = new Date();
    const dd = String(today.getDate()).padStart(2, '0');
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const yyyy = today.getFullYear();
    if (bookingId) {
        const safeBkId = String(bookingId).replace(/[\/\\?%*:|"<>]/g, '').trim();
        return `${safe}_${safeBkId}_${dd}-${mm}-${yyyy}.pdf`;
    }
    return `${safe}_${dd}-${mm}-${yyyy}.pdf`;
};

const resolveLetterheadBackgroundImage = async ({ tenantId, backgroundImageUrl, customizationBackgroundImageUrl }) => {
    const directBackground = String(backgroundImageUrl ?? "").trim();
    if (directBackground) {
        return directBackground;
    }

    const savedBackground = String(customizationBackgroundImageUrl ?? "").trim();
    if (savedBackground) {
        return savedBackground;
    }

    if (!tenantId) {
        return "";
    }

    const templateDoc = await Template.findOne({ tenantId }).select("template").lean();
    return String(templateDoc?.template ?? "").trim();
};

// ---------------------------------------------------------------------------
// Franchise letterheads (Print Settings > Franchise Letterheads)
// A report of a franchisee's booking is printed on the letterhead the lab assigned to that
// franchisee, in place of the lab's own: it wins over the image a report page sends, the one
// saved with the report and the lab's templates. It only replaces a letterhead: a PDF asked
// for without letterhead stays without one.
// ---------------------------------------------------------------------------

/**
 * @returns {Promise<null | { url: string, franchiseeId: string, layout: object | null, preview: boolean }>}
 * `previewFranchiseeId` (Print Settings preview, lab only): that franchisee's saved letterhead,
 * whoever the report belongs to; its layout then comes from the request (unsaved form values).
 */
const resolveFranchiseLetterheadOverride = async ({ tenantId, bookingId, reportId, previewFranchiseeId = "" }) => {
    if (previewFranchiseeId) {
        const doc = await getFranchiseLetterheadByFranchisee({ tenantId, franchiseeId: previewFranchiseeId });
        if (!String(doc?.url || "").trim()) {
            const error = new Error("No letterhead is saved for this franchisee yet.");
            error.statusCode = 404;
            throw error;
        }
        return { url: String(doc.url).trim(), franchiseeId: String(doc.franchiseeId), layout: null, preview: true };
    }

    const resolved = await resolveFranchiseLetterheadForReport({ tenantId, bookingId, reportId });
    const url = String(resolved.letterhead?.url || "").trim();
    if (!url) return null;

    return {
        url,
        franchiseeId: String(resolved.letterhead.franchiseeId),
        layout: getFranchiseLayoutOverrides(resolved.letterhead),
        preview: false,
    };
};

// Puts a resolved franchise letterhead (and its own layout, if it has one) on the render values.
// The flags keep pdfgeneratorcontroller2/3 from saving the franchise image or layout into the
// report's customization, so removing the franchise letterhead later restores the lab's.
const applyFranchiseLetterheadToValues = (values, override) => {
    if (!values || !override) return values;
    values.backgroundImageUrl = override.url;
    if (override.layout) Object.assign(values, override.layout);
    values.franchiseLetterheadApplied = true;
    values.franchiseLayoutApplied = Boolean(override.layout || override.preview);
    return values;
};

const escapeHtmlForPdf = (str) =>
    String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

const isTopLevelPdfSection = ($el) => {
    if (!$el || !$el.length) return false;
    return $el.parents('.documented-content, table, tr, td, .details-row, .interpretation, .moreDetails').length === 0;
};

// A row of the report's own results table whose page break was ticked on
// Enter Result. Rows of tables nested inside documented content (pasted
// Word/PDF tables) sit inside a <td> and are not report rows.
const isReportRowPageBreak = ($el) =>
    $el.is('tr') && $el.parents('td, .documented-content, .interpretation, .details-row, .moreDetails').length === 0;

const sanitizePdfHtmlContent = (html) => {
    if (!html || typeof html !== 'string') return html;
    // Format 5 uses its own 4-column semantic table structure and sanitizer
    if (/oh5-category-section|oh5-results-table/.test(html)) return html;
    try {
        const $ = cheerio.load(html, null, false);

        // 1. Defang rogue .section, .page, and .page-break classes inside nested containers (e.g. Word/PDF/PRISCA exports).
        //    Keep the page breaks ticked on the report's own result rows.
        $('.documented-content, .interpretation, .details-row, .moreDetails, table').each((_, container) => {
            const $container = $(container);
            $container.find('.section').removeClass('section').addClass('doc-inner-sec');
            $container.find('.page').removeClass('page');
            $container.find('.page-break')
                .filter((_, el) => !isReportRowPageBreak($(el)))
                .removeClass('page-break');
        });

        // 1b. A page break ticked on the FIRST result row of a section moves to the
        //     section, so its category / panel heading starts the new page too
        //     instead of being left alone at the bottom of the previous page.
        //     `row-page-break` (not `page-break`) because top-level section
        //     `page-break` classes are re-normalised from the categorizedPDF setting.
        $('tr.page-break').each((_, tr) => {
            const $tr = $(tr);
            if (!isReportRowPageBreak($tr)) return;
            const $section = $tr.closest('.section');
            if (!$section.length || !isTopLevelPdfSection($section)) return;
            const $table = $tr.closest('table');
            const isFirstTable = $section.find('table').first()[0] === $table[0];
            const isFirstRow = $tr.prevAll('tr').length === 0 && $tr.parent().prevAll('tbody').length === 0;
            if (isFirstTable && isFirstRow) {
                $tr.removeClass('page-break');
                $section.addClass('row-page-break');
            }
        });

        // 2. Strip destructive inline styles inside documented-content and interpretations
        $('.documented-content, .interpretation, .details-row, .moreDetails').each((_, container) => {
            const $container = $(container);
            $container.find('[style]').addBack('[style]').each((_, el) => {
                const $el = $(el);
                let style = $el.attr('style') || '';
                style = style
                    .replace(/(^|;)\s*font-size\s*:\s*[^;]+;?/gi, ';')
                    .replace(/(^|;)\s*font-family\s*:\s*[^;]+;?/gi, ';')
                    .replace(/(^|;)\s*-webkit-text-stroke-width\s*:\s*[^;]+;?/gi, ';')
                    .replace(/(^|;)\s*page-break-before\s*:\s*[^;]+;?/gi, ';')
                    .replace(/(^|;)\s*page-break-after\s*:\s*[^;]+;?/gi, ';')
                    .replace(/(^|;)\s*break-before\s*:\s*[^;]+;?/gi, ';')
                    .replace(/(^|;)\s*break-after\s*:\s*[^;]+;?/gi, ';')
                    .trim()
                    .replace(/^;+|;+$/g, '');
                if (style) $el.attr('style', style);
                else $el.removeAttr('style');
            });
            $container.find('[data-mce-style]').removeAttr('data-mce-style');

            // 3. Normalize tables & figures inside documented content to prevent horizontal blowout
            $container.find('figure.table, figure.image, figure').each((_, fig) => {
                const $fig = $(fig);
                $fig.removeAttr('width');
                let style = $fig.attr('style') || '';
                style = style.replace(/width\s*:\s*[^;]+;?/gi, '');
                $fig.attr('style', (style ? style + ';' : '') + 'max-width:100% !important;width:100% !important;box-sizing:border-box !important;margin:4px auto !important;');
            });

            $container.find('table').each((_, tbl) => {
                const $tbl = $(tbl);
                $tbl.removeAttr('width');
                let style = $tbl.attr('style') || '';
                style = style.replace(/width\s*:\s*[^;]+;?/gi, '');
                $tbl.attr('style', (style ? style + ';' : '') + 'width:100% !important;max-width:100% !important;border-collapse:collapse !important;table-layout:auto !important;');
            });

            $container.find('td, th').each((_, cell) => {
                const $cell = $(cell);
                let style = $cell.attr('style') || '';
                const match = style.match(/width\s*:\s*(\d+(?:\.\d+)?)\s*px/i);
                if (match && parseFloat(match[1]) > 600) {
                    style = style.replace(/width\s*:\s*\d+(?:\.\d+)?\s*px;?/gi, 'width:auto;');
                    $cell.attr('style', style);
                }
                const w = parseFloat($cell.attr('width') || '');
                if (!isNaN(w) && w > 600) {
                    $cell.removeAttr('width');
                }
            });

            $container.find('img').each((_, img) => {
                const $img = $(img);
                let style = $img.attr('style') || '';
                style = style.replace(/width\s*:\s*\d{3,}px;?/gi, '');
                $img.attr('style', (style ? style + ';' : '') + 'max-width:100% !important;height:auto !important;object-fit:contain !important;display:block !important;margin:4px auto !important;');
                const w = parseFloat($img.attr('width') || '');
                if (!isNaN(w) && w > 600) {
                    $img.removeAttr('width');
                    $img.removeAttr('height');
                }
            });

            // 4. Remove empty paragraphs and excessive breaks that inflate page heights
            $container.find('p').each((_, p) => {
                const $p = $(p);
                const text = $p.text().replace(/\u00a0/g, ' ').trim();
                if (!text && $p.find('img, table, svg, canvas').length === 0) {
                    $p.remove();
                }
            });
            $container.find('br + br + br').remove();
        });

        // 5. Ensure multi-test headers and parameters are properly styled
        $('table.test-table').each((_, table) => {
            const $table = $(table);
            let inMulti = false;
            $table.children('tbody').children('tr').each((_, tr) => {
                const $tr = $(tr);
                if ($tr.closest('.details-row, .interpretation, .documented-content, .moreDetails').length > 0) {
                    inMulti = false;
                    return;
                }
                if ($tr.find('.details-row, .interpretation, .documented-content, .remark-row').length > 0) {
                    inMulti = false;
                    return;
                }
                const $tdName = $tr.children('td.test-name');
                if (!$tdName.length) return;

                const rawName = $tdName.text().replace(/\s+/g, ' ').trim();
                if (!rawName) return;

                const valText = $tr.find('td.high-low, td:nth-child(3)').text().replace(/^[HL]\s*/, '').trim();
                const unitText = $tr.find('td:nth-child(4)').text().trim();
                const refText = $tr.find('td:nth-child(5)').text().trim();

                const isEmptyVal = !valText || valText === '-' || valText === 'null';
                const isEmptyUnit = !unitText || unitText === '-' || unitText === 'null' || unitText === '.';
                const isEmptyRef = !refText || refText === '-' || refText === 'null';

                const isExplicitMulti = $tr.hasClass('multi-test-row') ||
                    $tdName.find('.multi-test-name').length > 0;

                const isExplicitParam = $tr.hasClass('parameter-row') ||
                    $tdName.hasClass('parameter-name') ||
                    $tdName.attr('id') === 'parameters' ||
                    /padding-left\s*:\s*20px/i.test($tdName.attr('style') || '');

                const isStructuralMulti = !isExplicitParam && isEmptyVal && isEmptyUnit && isEmptyRef;

                if (isExplicitMulti || isStructuralMulti) {
                    inMulti = true;
                    $tr.removeClass('parameter-row').addClass('multi-test-row');
                    $tdName.removeClass('parameter-name');
                    $tdName.attr('style', 'padding-left: 0 !important; text-indent: 0 !important;');
                    let $span = $tdName.find('.multi-test-name');
                    if (!$span.length) {
                        $span = $('<span></span>').addClass('multi-test-name');
                        $span.text(rawName.toUpperCase());
                        $tdName.empty().append($span);
                    } else {
                        $span.text($span.text().trim().toUpperCase());
                    }
                    $span.attr('style', 'font-weight: 700 !important; text-decoration: underline !important; display: inline-block;');
                } else if (isExplicitParam || inMulti) {
                    $tr.removeClass('multi-test-row').addClass('parameter-row');
                    $tdName.addClass('parameter-name');
                    const existingStyle = $tdName.attr('style') || '';
                    if (!/padding-left\s*:\s*20px/i.test(existingStyle)) {
                        $tdName.attr('style', (existingStyle ? existingStyle + '; ' : '') + 'padding-left: 20px !important;');
                    }
                }
            });
        });

        return $.html();
    } catch (err) {
        console.warn('Could not sanitize PDF HTML content:', err);
        return html;
    }
};

const buildHeaderFromReport = (reportData) => {
    if (!reportData) return '';
    const patientName = escapeHtmlForPdf(reportData.patientName || '');
    const ageSex = escapeHtmlForPdf(`${reportData.year || ''} / ${reportData.gender || ''}`);
    const doctorName = escapeHtmlForPdf(reportData.doctorName || 'Self');
    const bookingId = escapeHtmlForPdf(reportData.bookingId || '');
    const labName = escapeHtmlForPdf(reportData.labName || '');
    const dateStr = reportData.createdAt ? new Date(reportData.createdAt).toLocaleDateString('en-GB') : '';

    return `
    <div class="report-details" style="width: 100%; display: flex; justify-content: center; align-items: center;">
        <div class="report-details-innerDiv2" style="width: 100%; display: flex; justify-content: space-between; font-size: 11px; padding: 6px 12px; border-bottom: 1px solid #333;">
            <div style="flex: 1;">
                <div><strong>Patient Name:</strong> ${patientName}</div>
                <div><strong>Age / Sex:</strong> ${ageSex}</div>
                <div><strong>Referred By:</strong> ${doctorName}</div>
                ${labName ? `<div><strong>Lab Name:</strong> ${labName}</div>` : ''}
            </div>
            <div style="text-align: right;">
                <div><strong>Booking ID:</strong> ${bookingId}</div>
                ${dateStr ? `<div><strong>Date:</strong> ${dateStr}</div>` : ''}
            </div>
        </div>
    </div>`;
};


const sanitizeCategoryAndTestDataForPdf = (categories) => {
    if (!Array.isArray(categories)) return [];
    const result = [];
    const stripHtml = (val) => {
        if (!val) return '';
        return String(val).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
    };

    categories.forEach((cat) => {
        if (!cat) return;
        const catName = String(cat.category || '').trim();
        const titleName = String(cat.title || cat.panelName || '').trim();
        const panelId = cat.panelId ? String(cat.panelId).trim() : null;

        const hasTests = Array.isArray(cat.tests) && cat.tests.length > 0;
        const interpText = stripHtml(cat.interpretation);
        const hasInterp = interpText.length > 0;
        const hasNotes = Boolean(cat.notes || cat.remarks || cat.advice);

        const existing = result.find(c => {
            const cCat = String(c.category || '').trim();
            const cTitle = String(c.title || c.panelName || '').trim();
            const cPanelId = c.panelId ? String(c.panelId).trim() : null;

            if (cCat !== catName) return false;
            if (panelId && cPanelId && panelId === cPanelId) return true;
            return cTitle === titleName;
        });

        if (existing) {
            if (hasTests) {
                existing.tests = (existing.tests || []).concat(cat.tests);
            }
            if (!existing.interpretation && hasInterp) {
                existing.interpretation = cat.interpretation;
            }
            if (!existing.notes && cat.notes) existing.notes = cat.notes;
            if (!existing.remarks && cat.remarks) existing.remarks = cat.remarks;
            if (!existing.advice && cat.advice) existing.advice = cat.advice;
            if (!existing.panelId && panelId) existing.panelId = panelId;
            if (!existing.panelName && cat.panelName) existing.panelName = cat.panelName;
        } else {
            if (hasTests || hasInterp || hasNotes) {
                result.push({ ...cat });
            }
        }
    });

    result.forEach(cat => {
        if (cat.interpretation && Array.isArray(cat.tests)) {
            const interpClean = stripHtml(cat.interpretation);
            if (interpClean.length > 0) {
                cat.tests = cat.tests.filter(t => {
                    if (t && t.details && !t.testName && !t.value) {
                        const dClean = stripHtml(t.details);
                        if (dClean === interpClean || (dClean.length > 20 && (interpClean.includes(dClean) || dClean.includes(interpClean)))) {
                            return false;
                        }
                    }
                    return true;
                });
            }
        }
    });

    return result;
};

const buildHtmlFromReport = (reportData) => {
    if (!reportData || !Array.isArray(reportData.CategoryAndTest)) return '';
    const categoriesToRender = sanitizeCategoryAndTestDataForPdf(reportData.CategoryAndTest);
    let sectionsHtml = '';
    categoriesToRender.forEach((categoryData, index) => {
        const isPanel = categoryData.type === 'panel' || (categoryData.title && categoryData.title !== categoryData.category && !String(categoryData.title).includes('Unknown Title'));
        const panelTitle = isPanel ? (categoryData.panelName || categoryData.title || '') : '';
        const categoryTitle = categoryData.category || '';

        let headings = '<div class="headings" style="text-align: center; width: 100%; margin: 6px auto;">';
        if (categoryTitle) {
            headings += `<h3 style="text-align: center; margin: 0;">${escapeHtmlForPdf(categoryTitle)}</h3>`;
        }
        if (isPanel && panelTitle) {
            headings += `<h4 style="text-align: center; margin: 0;">${escapeHtmlForPdf(panelTitle)}</h4>`;
        }
        headings += '</div>';

        let rowsHtml = '';
        let inMultiHeader = false;
        (categoryData.tests || []).forEach(test => {
            if (!test) return;
            // Page break ticked on Enter Result: the first row this entry emits
            // starts a new page.
            let pendingPageBreak = Boolean(test.pagebreak);
            const takePageBreak = () => {
                const cls = pendingPageBreak ? ' page-break' : '';
                pendingPageBreak = false;
                return cls;
            };

            if (test?.isInterpretation) {
                inMultiHeader = false;
                rowsHtml += `<tr class="${takePageBreak().trim()}"><td class="wrong"></td><td colspan="4" class="details-row interpretation-row"><div class="interpretation"><p style="font-weight: bold;">Interpretation</p><div class="documented-content">${test.details || ''}</div></div></td></tr>`;
                return;
            }

            // Case A: Test with multiple parameters in an array
            if (Array.isArray(test.parameters) && test.parameters.length > 1) {
                inMultiHeader = false;
                const parentName = escapeHtmlForPdf(String(test.Name || test.testName || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase());
                rowsHtml += `<tr class="multi-test-row${takePageBreak()}">
                    <td class="wrong"></td>
                    <td class="test-name" style="padding-left:0 !important;text-indent:0 !important;"><span class="multi-test-name" style="font-weight: 700 !important; text-decoration: underline !important; display: inline-block;">${parentName}</span></td>
                    <td class="high-low"></td>
                    <td></td>
                    <td></td>
                </tr>`;

                test.parameters.forEach(param => {
                    let suffix = '';
                    const ref = param.reference ?? param.text ?? '';
                    const val = param.value ?? param.result ?? param.defaultresult ?? '';
                    if (ref && val) {
                        const parts = String(ref).split(' - ');
                        if (parts.length === 2) {
                            const low = parseFloat(parts[0]);
                            const high = parseFloat(parts[1]);
                            const v = parseFloat(val);
                            if (!isNaN(low) && !isNaN(high) && !isNaN(v)) {
                                if (v < low) suffix = 'L';
                                else if (v > high) suffix = 'H';
                            }
                        }
                    }
                    const isBold = suffix || (typeof val === 'string' && val.toLowerCase().includes('positive'));
                    const pName = escapeHtmlForPdf(param.Para_name || param.parameterName || param.name || '');
                    rowsHtml += `<tr class="parameter-row ${isBold ? 'BoldRow' : ''}${param.pagebreak ? ' page-break' : ''}" style="${isBold ? 'font-weight:bold;' : ''}">
                        <td class="wrong"></td>
                        <td class="test-name parameter-name" style="padding-left: 20px !important;"><span class="parameter-text">${pName}</span></td>
                        <td class="high-low"><div class="HL"><span>${suffix}</span></div><span>${escapeHtmlForPdf(val)}</span></td>
                        <td>${escapeHtmlForPdf(param.unit || '')}</td>
                        <td>${escapeHtmlForPdf(ref)}</td>
                    </tr>`;
                });

                if (test.remark) {
                    rowsHtml += `<tr><td class="wrong"></td><td colspan="4" class="remark-row"><div>Remark:</div> ${escapeHtmlForPdf(test.remark)}</td></tr>`;
                }
                if (test.details) {
                    rowsHtml += `<tr><td class="wrong"></td><td colspan="4" class="details-row"><div class="documented-content">${test.details}</div></td></tr>`;
                }
                return;
            }

            const rawName = String(test?.testName ?? '').trim();
            if (!rawName || rawName === 'null') {
                if (test?.details) {
                    rowsHtml += `<tr class="${takePageBreak().trim()}"><td class="wrong"></td><td colspan="4" class="details-row"><div class="documented-content">${test.details}</div></td></tr>`;
                }
                if (test?.remark) {
                    rowsHtml += `<tr class="${takePageBreak().trim()}"><td class="wrong"></td><td colspan="4" class="remark-row"><div>Remark:</div> ${escapeHtmlForPdf(test.remark)}</td></tr>`;
                }
                return;
            }

            if (test.isDocumented) {
                inMultiHeader = false;
                rowsHtml += `<tr class="${takePageBreak().trim()}"><td class="wrong"></td><td colspan="4" style="padding: 0; border: none;"><div class="documented-content">${test.testName || ''}</div></td></tr>`;
            } else {
                const isExplicitParam = Boolean(test.isParameter) || /id=(["'])parameters\1/.test(rawName);
                const isExplicitMulti = Boolean(test.isMultiHeader);
                const isImplicitMulti = !isExplicitParam &&
                    (test.value === null || test.value === undefined || test.value === '' || test.value === 'null') &&
                    !test.unit && !test.reference;

                const isMulti = isExplicitMulti || isImplicitMulti;
                let isParam = false;
                if (isMulti) {
                    inMultiHeader = true;
                } else if (test.isParameter === false && !isExplicitParam) {
                    inMultiHeader = false;
                } else if (isExplicitParam || inMultiHeader) {
                    isParam = true;
                }

                if (isMulti) {
                    const multiName = escapeHtmlForPdf(String(rawName.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).toUpperCase());
                    rowsHtml += `<tr class="multi-test-row${takePageBreak()}">
                        <td class="wrong"></td>
                        <td class="test-name" style="padding-left:0 !important;text-indent:0 !important;"><span class="multi-test-name" style="font-weight: 700 !important; text-decoration: underline !important; display: inline-block;">${multiName}</span></td>
                        <td class="high-low"></td>
                        <td></td>
                        <td></td>
                    </tr>`;
                } else {
                    let suffix = '';
                    if (test.reference && test.value) {
                        const parts = String(test.reference).split(' - ');
                        if (parts.length === 2) {
                            const low = parseFloat(parts[0]);
                            const high = parseFloat(parts[1]);
                            const val = parseFloat(test.value);
                            if (!isNaN(low) && !isNaN(high) && !isNaN(val)) {
                                if (val < low) suffix = 'L';
                                else if (val > high) suffix = 'H';
                            }
                        }
                    }
                    const isBold = suffix || (typeof test.value === 'string' && test.value.toLowerCase().includes('positive'));
                    const cleanName = rawName.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
                    const tdClass = isParam ? 'test-name parameter-name' : 'test-name';
                    const tdStyle = isParam ? ' style="padding-left: 20px !important;"' : '';
                    const innerText = isParam
                        ? `<span class="parameter-text">${escapeHtmlForPdf(cleanName)}</span>`
                        : escapeHtmlForPdf(cleanName);

                    rowsHtml += `<tr class="${isParam ? 'parameter-row ' : ''}${isBold ? 'BoldRow' : ''}${takePageBreak()}" style="${isBold ? 'font-weight:bold;' : ''}">
                        <td class="wrong"></td>
                        <td class="${tdClass}"${tdStyle}>${innerText}</td>
                        <td class="high-low"><div class="HL"><span>${suffix}</span></div><span>${escapeHtmlForPdf(test.value || '')}</span></td>
                        <td>${escapeHtmlForPdf(test.unit || '')}</td>
                        <td>${escapeHtmlForPdf(test.reference || '')}</td>
                    </tr>`;
                }
            }

            if (test.remark) {
                rowsHtml += `<tr><td class="wrong"></td><td colspan="4" class="remark-row"><div>Remark:</div> ${escapeHtmlForPdf(test.remark)}</td></tr>`;
            }
            if (test.details && !test.isInterpretation) {
                rowsHtml += `<tr><td class="wrong"></td><td colspan="4" class="details-row"><div class="documented-content">${test.details}</div></td></tr>`;
            }
        });

        if (categoryData.advice) rowsHtml += `<tr><td class="wrong"></td><td colspan="4" class="advice"><div>Advice:</div> <span class="documented-content">${categoryData.advice}</span></td></tr>`;
        if (categoryData.notes) rowsHtml += `<tr><td class="wrong"></td><td colspan="4" class="notes"><div>Notes:</div> <span class="documented-content">${categoryData.notes}</span></td></tr>`;
        if (categoryData.remarks) rowsHtml += `<tr><td class="wrong"></td><td colspan="4" class="remarks"><div>Remarks:</div> <span class="documented-content">${categoryData.remarks}</span></td></tr>`;
        if (categoryData.interpretation) {
            rowsHtml += `<tr><td class="wrong"></td><td colspan="4" class="details-row interpretation-row"><div class="interpretation"><p style="font-weight: bold;">Interpretation</p><div class="documented-content">${categoryData.interpretation}</div></div></td></tr>`;
        }

        const isPageBreak = Boolean(reportData.categorizedPDF && index > 0);
        sectionsHtml += `<div class="section${isPageBreak ? ' page-break' : ''}" data-panel-name="${panelTitle ? escapeHtmlForPdf(panelTitle) : ''}">
            ${headings}
            <table class="test-table">
                <thead><tr><th class="deletion"></th><th>Test Name</th><th class="valuecell">Value</th><th>Unit</th><th>Reference</th></tr></thead>
                <tbody>${rowsHtml}</tbody>
            </table>
        </div>`;
    });

    if (reportData.MoreDetails) {
        sectionsHtml += `<div class="moreDetails"><span>Additional Findings :-</span><br><div class="documented-content">${reportData.MoreDetails}</div></div>`;
    }

    const fullHtml = `<html><head></head><body><div class="container2" id="containerpdf"><div class="table-div" id="tables-container">${sectionsHtml}</div></div></body></html>`;
    return sanitizePdfHtmlContent(fullHtml);
};

// Format 5 card titles (see createCalloutCard calls in reportFormat5.js / the snapshot service)
const FORMAT5_CATEGORY_CARD_TITLES = new Set(['medical advice', 'technical note', 'remarks']);

/**
 * Selective download for Format 5 markup. A Format 5 section is a flat run of
 * banners, result tables and callout cards, so whole entries are kept or dropped
 * together: a test's rows with its profile heading and its own remark / note cards.
 * Empty tables and sections are removed; End Of Report and additional findings stay.
 */
const filterFormat5BodyBySelection = ($, { matchCandidate, sectionCandidates, testCandidates }) => {
    const cleanKey = (s) => String(s ?? '').replace(/<[^>]*>/g, ' ').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const sections = $('.section.oh5-category-section').filter((_, el) => isTopLevelPdfSection($(el)));

    sections.each((_, secEl) => {
        const $sec = $(secEl);
        const panelName = String($sec.attr('data-panel-name') || '').trim();
        const packageName = String($sec.attr('data-package-name') || '').trim();

        // A selected panel / package keeps its whole section
        if ((panelName && matchCandidate(panelName, sectionCandidates)) ||
            (packageName && matchCandidate(packageName, sectionCandidates))) {
            return;
        }
        if (testCandidates.length === 0) {
            $sec.remove();
            return;
        }

        const blocks = new Map();      // key -> { names: [], heading }
        const units = [];              // { el, kind: 'section' | 'heading' | 'block', blockKey, heading }
        const tables = [];
        let panelBannerSeen = false;
        let contentSeen = false;
        let lastBlockKey = null;
        let heading = null;            // { el, name, matched, kind: null | 'profile' | 'implicit', keys: Set, open }
        let fallbackKey = 0;

        const getBlock = (key) => {
            if (!blocks.has(key)) blocks.set(key, { names: [], heading: null });
            return blocks.get(key);
        };

        $sec.children().each((__, childEl) => {
            const $child = $(childEl);

            if ($child.hasClass('oh5-category-banner')) {
                units.push({ el: childEl, kind: 'section' });
                return;
            }

            if ($child.hasClass('oh5-profile-banner')) {
                const name = $child.text().trim();
                if (!panelBannerSeen && !contentSeen && panelName && cleanKey(name) === cleanKey(panelName)) {
                    panelBannerSeen = true;
                    units.push({ el: childEl, kind: 'section' });
                    return;
                }
                heading = { el: childEl, name, matched: matchCandidate(name, testCandidates), kind: null, keys: new Set(), open: true };
                units.push({ el: childEl, kind: 'heading', heading });
                return;
            }

            if (childEl.tagName === 'table' || $child.is('table')) {
                contentSeen = true;
                tables.push(childEl);
                $child.find('> tbody > tr').each((___, rowEl) => {
                    const $row = $(rowEl);
                    const $idx = $row.find('[data-test-idx]').first();
                    const testIdx = $idx.attr('data-test-idx');
                    const isProfileParam = $idx.attr('data-param-idx') !== undefined;
                    const isParamRow = $row.hasClass('oh5-param-row') || $row.hasClass('parameter-row');
                    const blockKey = testIdx !== undefined ? `t${testIdx}` : `r${fallbackKey++}`;
                    const block = getBlock(blockKey);
                    const isNewBlock = blockKey !== lastBlockKey;

                    // Attach the block to the open profile heading (if it belongs to it)
                    if (isNewBlock && heading?.open) {
                        if (heading.kind === null) {
                            heading.kind = isProfileParam ? 'profile' : 'implicit';
                            heading.keys.add(blockKey);
                            block.heading = heading;
                        } else if (heading.kind === 'implicit' && isParamRow && !isProfileParam) {
                            heading.keys.add(blockKey);
                            block.heading = heading;
                        } else {
                            heading.open = false;
                        }
                    }

                    if (!isProfileParam) {
                        const rowName = $row.attr('data-test-name') || $row.find('.test-name').first().text();
                        if (rowName) block.names.push(rowName);
                    } else if (!block.heading && panelName) {
                        // Multi-parameter test titled like its panel (no own heading)
                        block.names.push(panelName);
                    }

                    units.push({ el: rowEl, kind: 'block', blockKey });
                    lastBlockKey = blockKey;
                });
                return;
            }

            if ($child.hasClass('oh5-documented-card') || $child.hasClass('documented-content')) {
                contentSeen = true;
                if (heading) heading.open = false;
                const blockKey = `d${fallbackKey++}`;
                getBlock(blockKey).names.push($child.text());
                units.push({ el: childEl, kind: 'block', blockKey });
                lastBlockKey = blockKey;
                return;
            }

            if ($child.hasClass('oh5-interpretation-card')) {
                const title = $child.find('.oh5-interpretation-title').first().text().trim().toLowerCase();
                if (FORMAT5_CATEGORY_CARD_TITLES.has(title) || !lastBlockKey) {
                    units.push({ el: childEl, kind: 'section' });
                } else {
                    units.push({ el: childEl, kind: 'card', blockKey: lastBlockKey });
                }
                return;
            }

            units.push({ el: childEl, kind: 'section' });
        });

        // Category-level "Clinical Interpretation" sits after the last entry of the section
        for (let i = units.length - 1; i >= 0; i--) {
            const unit = units[i];
            if (unit.kind !== 'card') break;
            const title = $(unit.el).find('.oh5-interpretation-title').first().text().trim().toLowerCase();
            if (title === 'clinical interpretation') unit.kind = 'section';
        }

        const keptBlocks = new Set();
        blocks.forEach((block, key) => {
            if (block.heading?.matched || block.names.some((name) => matchCandidate(name, testCandidates))) {
                keptBlocks.add(key);
            }
        });

        if (keptBlocks.size === 0) {
            $sec.remove();
            return;
        }

        units.forEach((unit) => {
            if (unit.kind === 'section') return;
            if (unit.kind === 'heading') {
                const keepHeading = Array.from(unit.heading.keys).some((key) => keptBlocks.has(key));
                if (!keepHeading) $(unit.el).remove();
                return;
            }
            if (!keptBlocks.has(unit.blockKey)) $(unit.el).remove();
        });

        tables.forEach((tableEl) => {
            if ($(tableEl).find('> tbody > tr').length === 0) $(tableEl).remove();
        });
    });
};

const filterHtmlContentBySelection = ({ htmlContent, header, selectedItems, filteredPanels, filteredTests, filteredPackages,
    packagePanels = [], packageTests = [], categorizedPDF = false }) => {
    if (!htmlContent) return { htmlContent, header };

    // Panels / tests a selected package expands to (resolved by the caller from the package)
    const expandedPanels = Array.isArray(packagePanels) ? packagePanels : [];
    const expandedTests = Array.isArray(packageTests) ? packageTests : [];
    const rawPanels = [...(Array.isArray(filteredPanels) ? filteredPanels : []), ...expandedPanels];
    const rawTests = [...(Array.isArray(filteredTests) ? filteredTests : []), ...expandedTests];
    const rawPackages = Array.isArray(filteredPackages) ? filteredPackages : [];
    const rawSelected = Array.isArray(selectedItems) ? selectedItems : [];

    // Tags are stripped so documented entries (named by their HTML) match their text
    const cleanStr = (s) => String(s ?? '').replace(/<[^>]*>/g, ' ').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const cleanNoParens = (s) => cleanStr(String(s ?? '').replace(/\([^)]*\)/g, ''));

    const matchCandidate = (target, candidates) => {
        if (!target || !Array.isArray(candidates) || candidates.length === 0) return false;
        const tClean = cleanStr(target);
        const tNoParens = cleanNoParens(target);
        if (!tClean) return false;

        return candidates.some(cand => {
            const cStr = typeof cand === 'object' ? (cand?.name || cand?.title || '') : cand;
            const cClean = cleanStr(cStr);
            const cNoParens = cleanNoParens(cStr);
            if (!cClean) return false;
            return tClean === cClean || (tNoParens && tNoParens === cNoParens);
        });
    };

    // Candidates for panels (from filteredPanels, filteredPackages, or selectedItems)
    const panelCandidates = rawPanels.length > 0 || rawPackages.length > 0
        ? [...rawPanels, ...rawPackages]
        : rawSelected;

    // Candidates for individual tests (only if tests were selected, or if caller provided selectedItems without panels)
    const testCandidates = rawTests.length > 0
        ? rawTests
        : (rawPanels.length === 0 && rawPackages.length === 0 ? rawSelected : []);

    // What the user picked (package names, not their expanded contents) — shown in the header
    const allSelectedList = Array.from(new Set(
        [
            ...rawSelected,
            ...(Array.isArray(filteredPanels) ? filteredPanels : []),
            ...(Array.isArray(filteredTests) ? filteredTests : []),
            ...rawPackages,
        ]
            .map(item => String(typeof item === 'object' ? (item?.name || item?.title || '') : item).trim())
            .filter(Boolean)
    ));

    if (allSelectedList.length === 0) {
        return { htmlContent: sanitizePdfHtmlContent(htmlContent), header };
    }

    let updatedHtml = sanitizePdfHtmlContent(htmlContent);

    try {
        const $ = cheerio.load(updatedHtml, null, false);
        const sections = $('.section').filter((_, el) => isTopLevelPdfSection($(el)));

        if (isFormat5BodyMarkup(updatedHtml)) {
            filterFormat5BodyBySelection($, {
                matchCandidate,
                sectionCandidates: panelCandidates,
                testCandidates,
            });
            // Surviving sections follow the report's category page-break setting
            $('.section.oh5-category-section').filter((_, el) => isTopLevelPdfSection($(el))).each((idx, secEl) => {
                const $sec = $(secEl);
                if (categorizedPDF && idx > 0) {
                    $sec.addClass('page-break oh5-page-break-before');
                } else {
                    $sec.removeClass('page-break oh5-page-break-before');
                }
            });
        } else if (sections.length > 0) {
            sections.each((_, secEl) => {
                const $sec = $(secEl);
                const h4Text = $sec.find('h4').clone().children('.delete-btn').remove().end().text().trim();
                const h3Text = $sec.find('h3').clone().children('.delete-btn').remove().end().text().trim();
                const h2Text = $sec.find('h2').clone().children('.delete-btn').remove().end().text().trim();
                const testHeading = $sec.find('.test-heading').text().trim();
                const dataPanelName = $sec.attr('data-panel-name') || '';

                const panelTitle = h4Text || testHeading || dataPanelName || (h2Text ? h3Text : '');
                const categoryTitle = h2Text || (!h4Text ? h3Text : '') || $sec.find('.category-heading').text().trim();
                const isPanelSection = Boolean(h4Text || (dataPanelName && dataPanelName !== 'null' && dataPanelName !== categoryTitle));

                if (isPanelSection) {
                    const isPanelMatch = matchCandidate(panelTitle, panelCandidates) ||
                                         matchCandidate(h4Text, panelCandidates) ||
                                         matchCandidate(dataPanelName, panelCandidates);

                    if (isPanelMatch) {
                        // Keep the entire requested panel
                        return;
                    } else {
                        // Unselected panel: remove entire section to avoid leaking sub-tests or duplicating tests
                        $sec.remove();
                        return;
                    }
                }

                // If user did not select any individual tests (they only selected panels), remove this non-panel section!
                if (testCandidates.length === 0) {
                    $sec.remove();
                    return;
                }

                // Check individual top-level rows in non-panel / standalone test sections against testCandidates
                const rows = $sec.find('> table > tbody > tr, > .table-scroll > table > tbody > tr, table.test-table > tbody > tr')
                    .filter((_, trEl) => $(trEl).parents('.documented-content, .interpretation, .moreDetails').length === 0);
                let hasKeptRow = false;
                let lastMainRowKept = false;

                rows.each((_, rowEl) => {
                    const $row = $(rowEl);
                    const isDetailOrRemark = $row.hasClass('details-row') || $row.hasClass('remark-row') || $row.hasClass('interpretation-row') || $row.find('.details-row, .remark-row, .interpretation-row').length > 0;
                    const isAnnotation = $row.hasClass('advice') || $row.hasClass('notes') || $row.hasClass('remarks');

                    if (isDetailOrRemark) {
                        if (lastMainRowKept) {
                            hasKeptRow = true;
                        } else {
                            $row.remove();
                        }
                        return;
                    }

                    if (isAnnotation) {
                        return;
                    }

                    const testName = $row.find('.test-name').clone().children('.delete-row-icon, .delete-btn').remove().end().text().trim() || $row.attr('data-test-name') || '';
                    const paramName = $row.attr('data-param-name') || '';
                    const dataTestName = $row.attr('data-test-name') || '';
                    const documentedContainer = $row.find('.documented-content, .editor-container, .editor-content');
                    const hasDocumented = documentedContainer.length > 0;

                    const isRowMatch = matchCandidate(testName, testCandidates) ||
                                       matchCandidate(paramName, testCandidates) ||
                                       matchCandidate(dataTestName, testCandidates);

                    if (isRowMatch) {
                        hasKeptRow = true;
                        lastMainRowKept = true;
                    } else if (hasDocumented) {
                        const docText = documentedContainer.text().trim();
                        if (matchCandidate(docText, testCandidates)) {
                            hasKeptRow = true;
                            lastMainRowKept = true;
                        } else {
                            $row.remove();
                            lastMainRowKept = false;
                        }
                    } else {
                        $row.remove();
                        lastMainRowKept = false;
                    }
                });

                if (!hasKeptRow) {
                    $sec.remove();
                }
            });

            // Normalize page breaks on surviving top-level sections based on categorizedPDF setting
            const remainingSections = $('.section').filter((_, el) => isTopLevelPdfSection($(el)));
            remainingSections.each((idx, secEl) => {
                const $sec = $(secEl);
                if (categorizedPDF) {
                    if (idx === 0) {
                        $sec.removeClass('page-break');
                    } else {
                        $sec.addClass('page-break');
                    }
                } else {
                    $sec.removeClass('page-break');
                }
            });
        } else {
            // Fallback for tables without .section wrapper
            const tables = $('table').filter((_, tbl) => $(tbl).parents('.documented-content, .interpretation, .moreDetails').length === 0);
            if (tables.length > 0) {
                const activeCandidates = testCandidates.length > 0 ? testCandidates : panelCandidates;
                tables.each((_, tblEl) => {
                    const $tbl = $(tblEl);
                    const rows = $tbl.find('> tbody > tr').filter((_, trEl) => $(trEl).parents('.documented-content, .interpretation, .moreDetails').length === 0);
                    let hasKeptRow = false;
                    let lastMainRowKept = false;

                    rows.each((_, rowEl) => {
                        const $row = $(rowEl);
                        const isDetailOrRemark = $row.hasClass('details-row') || $row.hasClass('remark-row') || $row.hasClass('interpretation-row');
                        if (isDetailOrRemark) {
                            if (lastMainRowKept) hasKeptRow = true;
                            else $row.remove();
                            return;
                        }

                        const testName = $row.find('.test-name').clone().children('.delete-row-icon, .delete-btn').remove().end().text().trim() || $row.attr('data-test-name') || '';
                        const paramName = $row.attr('data-param-name') || '';
                        const dataTestName = $row.attr('data-test-name') || '';
                        const documentedContainer = $row.find('.documented-content, .editor-container, .editor-content');
                        const hasDocumented = documentedContainer.length > 0;

                        const isRowMatch = matchCandidate(testName, activeCandidates) ||
                                           matchCandidate(paramName, activeCandidates) ||
                                           matchCandidate(dataTestName, activeCandidates);

                        if (isRowMatch) {
                            hasKeptRow = true;
                            lastMainRowKept = true;
                        } else if (hasDocumented && matchCandidate(documentedContainer.text().trim(), activeCandidates)) {
                            hasKeptRow = true;
                            lastMainRowKept = true;
                        } else {
                            $row.remove();
                            lastMainRowKept = false;
                        }
                    });

                    if (!hasKeptRow) {
                        $tbl.remove();
                    }
                });
            }
        }
        updatedHtml = $.html();
    } catch (filterErr) {
        console.error('Error filtering HTML by selection:', filterErr);
    }

    // Update header investigation display safely
    let updatedHeader = header;
    if (header && allSelectedList.length > 0) {
        try {
            const $hdr = cheerio.load(header, null, false);
            const $inv = $hdr('.investigationDiv .value, #investDiv .value, [data-field="uniquetestArray"], .investigation-value');
            if ($inv && $inv.length > 0) {
                $inv.text(allSelectedList.join(', '));
                updatedHeader = $hdr.html();
            }
        } catch (hdrErr) {
            console.warn('Could not update header investigation text:', hdrErr.message);
        }
    }

    return {
        htmlContent: updatedHtml,
        header: updatedHeader
    };
};

const pdfgeneratorcontroller2 = async ({ pdfformat, layerone, tenantId, bookingId, showInvest, BoldRow, HLinred, HighLow, RowSpacing,
    selectedFontSize, reportId, htmlContent,
    cssContent, header, footer, backgroundImageUrl, headermargin, footermargin, marginRight,
    marginLeft, investigationmargin, showlab, showdoctorfirst,
    showdoctorsecond, fileInputLab, fileInputDoctorleft, fileInputDoctorright, fileInputLabtext, bookingId: requestBookingId,
    fileInputDoctorlefttext, fileInputDoctorrighttext, DownloadPdf, headerContentGap,
    showCategory = true, showTestHeading = true, isSelectiveRequest = false, nablLogoUrl = "", nablSettings = null,
    requireLetterhead = false, franchiseLetterheadApplied = false, franchiseLayoutApplied = false, res }) => {

    // investigationmargin is the measured header height. Keep the body at the user-configured gap below it.
    investigationmargin = finitePdfNumber(investigationmargin, 135, { min: 60, max: 300 });

    const format3 = pdfformat === "reportFormat3" ? true : false;

    const cmToPx = (cm) => cm * 37.795;

    let headermarginPx;
    let footermarginPx;
    let marginRightPx;
    let marginLeftPx;

    // Conversion from cm to px
    if (marginRight || marginLeft) {
        marginRightPx = cmToPx(finitePdfNumber(marginRight, 0, { max: 10 }));
        marginLeftPx = cmToPx(finitePdfNumber(marginLeft, 0, { max: 10 }));
    }

    headermarginPx = cmToPx(finitePdfNumber(headermargin, 2.8, { max: 10 }));
    headermarginPx = cmToPx(finitePdfNumber(headermargin, 2.8, { max: 10 }));
    footermarginPx = cmToPx(finitePdfNumber(footermargin, 1, { max: 10 }));
    // Safe gap range: min 0.1 cm (strict restriction against 0 or negative overlap), max 10 cm, default 1 cm
    const safeHeaderContentGapCm = finitePdfNumber(headerContentGap, 1, { min: 0.1, max: 10 });

    try {
        const inlinedSegments = await inlinePdfHtmlSegments({ htmlContent, header, footer });
        htmlContent = sanitizePdfHtmlContent(inlinedSegments.htmlContent);
        header = inlinedSegments.header;
        footer = inlinedSegments.footer;

        const pdfBuffer = await withQueuedPdfPage(`report-pdf:${reportId}`, async (page) => {
            const contentWithCssAndImage = `
            <html>
                <head>
                    <style>
                        @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
                        *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
                            font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
                            -webkit-font-smoothing: antialiased;
                            -moz-osx-font-smoothing: grayscale;
                            text-rendering: optimizeLegibility;
                        }
                     *{
                                margin: 0px;
                                padding: 0px;
                                box-sizing: border-box;
                            }
                        ${cssContent}
                        #measure-header-box {
                            position: absolute;
                            left: -9999px;
                            top: 0;
                            width: 100%;
                            visibility: hidden;
                            pointer-events: none;
                        }
                        #measure-header-box .pdf-header-div {
                            width: ${format3 ? "100%" : "95%"}; 
                            margin: 0 auto;
                            border: ${(format3) ? "none" : "1px solid black"};
                        }
                        #measure-header-box .report-details {
                            margin: 0 !important;
                            padding: 0 !important;
                        }
                        #measure-header-box .report-details-innerDiv2 {
                            width: ${format3 ? "95%" : "100%"} !important;
                            font-size: 12px;
                            border: none !important;
                        }
                        #measure-header-box #investDiv {
                            display: ${showInvest ? 'flex' : 'none'} !important;
                        }
                        #measure-header-box .time-div {
                            width: 40% !important;
                        }
                        html, body {
                            margin: 0 !important;
                            padding: 0 !important;
                        }
                        .middle, .container2, .table-div, table, .section, .headings {
                            margin-top: 0 !important;
                            padding-top: 0 !important;
                        }
                        .headings h1, .headings h2, .headings h3, .headings h4, .headings h5, .headings h6, .headings p,
                        h1, h2, h3, h4, h5, h6 {
                            margin-top: 0 !important;
                        }
                        tr.page-break {
                            page-break-before: always !important;
                            break-before: page !important;
                            display: table-row !important;
                        }
                        div.page-break, .section.page-break, .section.row-page-break {
                            page-break-before: always !important;
                            break-before: page !important;
                            display: block !important;
                        }
                        .test-table > tbody > tr:not(:has(.details-row)):not(:has(.documented-content)) {
                            page-break-inside: avoid !important;
                            break-inside: avoid !important;
                        }
                        .details-row, .interpretation, .documented-content, .moreDetails {
                            page-break-inside: auto !important;
                            break-inside: auto !important;
                        }
                        .details-row tr, .documented-content tr {
                            page-break-inside: avoid !important;
                            break-inside: avoid !important;
                        }
                        .details-row p, .documented-content p, .details-row li, .documented-content li {
                            page-break-inside: avoid;
                            break-inside: avoid;
                        }
                        .headings {
                            width: 100% !important;
                            text-align: center !important;
                            margin: 6px auto !important;
                        }
                        .headings h1, .headings h2, .headings h3, .headings h4, .headings h5, .headings h6,
                        .section-heading-main, .section-heading-sub, .test-heading, .category-heading {
                            text-align: center !important;
                            margin: 0 auto !important;
                            display: block !important;
                            width: 100% !important;
                        }
                        .wrong i, .delete-btn i {
                            display: none;
                        }
                        ${(showCategory === false || showCategory === 'false') ? `
                        .headings h2, .section-heading-main, .category-heading {
                            display: none !important;
                        }
                        ` : ''}
                        ${(showTestHeading === false || showTestHeading === 'false') ? `
                        .headings h3, .headings h4, .section-heading-sub, .test-heading {
                            display: none !important;
                        }
                        ` : ''}
                        ${((showCategory === false || showCategory === 'false') && (showTestHeading === false || showTestHeading === 'false')) ? `
                        .headings {
                            display: none !important;
                            margin: 0 !important;
                            padding: 0 !important;
                        }
                        .section-heading-row, .section-heading-cell, .section-heading-wrap {
                            display: none !important;
                        }
                        ` : ''}
                        tr, th, td, table td, table th, .high-low, .unit, .reference,
                        .details-row, .details-row *,
                        .documented-content, .documented-content *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6),
                        .interpretation, .interpretation *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6),
                        .moreDetails, .moreDetails *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6) {
                            font-size: ${selectedFontSize}px !important;
                            line-height: 1.35 !important;
                        }
                        .test-name, .test-name * {
                            font-size: ${Number(selectedFontSize) + 4}px !important;
                        }
                        .multi-test-name {
                            font-weight: 700 !important;
                            text-decoration: underline !important;
                            display: inline-block !important;
                        }
                        .multi-test-row td.test-name {
                            padding-left: 0 !important;
                            text-indent: 0 !important;
                        }
                        .parameter-row td.test-name,
                        .parameter-name,
                        td.parameter-name {
                            padding-left: 20px !important;
                        }
                        .documented-content h1, .interpretation h1 { font-size: ${Number(selectedFontSize) + 4}px !important; font-weight: bold !important; margin: 6px 0 !important; }
                        .documented-content h2, .interpretation h2 { font-size: ${Number(selectedFontSize) + 3}px !important; font-weight: bold !important; margin: 5px 0 !important; }
                        .documented-content h3, .interpretation h3 { font-size: ${Number(selectedFontSize) + 2}px !important; font-weight: bold !important; margin: 4px 0 !important; }
                        .documented-content h4, .interpretation h4 { font-size: ${Number(selectedFontSize) + 1}px !important; font-weight: bold !important; margin: 3px 0 !important; }
                        .documented-content, .interpretation, .moreDetails {
                            overflow-x: hidden !important;
                            word-wrap: break-word !important;
                            overflow-wrap: break-word !important;
                        }
                        .documented-content table, .interpretation table {
                            border-collapse: collapse !important;
                            width: 100% !important;
                            max-width: 100% !important;
                            table-layout: auto !important;
                            margin: 4px 0 !important;
                        }
                        .documented-content table td, .documented-content table th,
                        .interpretation table td, .interpretation table th {
                            border: 1px solid #d0d0d0 !important;
                            padding: 3px 5px !important;
                            word-break: break-word !important;
                        }
                        .documented-content figure.table, .interpretation figure.table {
                            width: 100% !important;
                            max-width: 100% !important;
                            margin: 4px 0 !important;
                            display: block !important;
                        }
                        .documented-content img, .interpretation img, .moreDetails img {
                            max-width: 100% !important;
                            height: auto !important;
                            display: block !important;
                            margin: 4px auto !important;
                        }
                        td {
                            padding-top: ${parseFloat(RowSpacing) / 2}px !important;
                            padding-bottom: ${parseFloat(RowSpacing) / 2}px !important;
                        }
                        td .HL span {
                        display: ${HighLow ? 'block' : 'none'};
                        }
                        .high-low .HL span {
                        color: ${HLinred ? 'red' : 'black'} !important;
                        }
                        .BoldRow td.high-low, .BoldRow td.high-low .cell-edit {
                        color: ${HLinred ? '#9b111e' : 'inherit'} !important;
                        }
                        .BoldRow {
                        font-weight: ${BoldRow ? 'bold' : '400'} !important; 
                        }
                        .deletion {
                        display: none !important;
                        }
                        td.wrong {
                        display: none !important;
                        }
                        .methods {
                            font-size: ${Math.max(8, selectedFontSize - 3)}px !important;
                            color: #565656 !important;
                            margin-top: 2px !important;
                        }
                    </style>
                </head>
                <body>
                    <div id="measure-header-box">
                        <div class="pdf-header-div">
                            ${header}
                        </div>
                    </div>
                    <div class="middle">
                    ${htmlContent}
                    </div>
                </body>
            </html>`;

            await page.setContent(contentWithCssAndImage, { waitUntil: 'domcontentloaded', timeout: pdfContentLoadTimeout });
            await waitForPdfDocumentReady(page);

            // Measure actual rendered header height in the A4 viewport
            const measuredHeaderHeightPx = await page.evaluate(() => {
                const el = document.querySelector('#measure-header-box .pdf-header-div');
                if (!el) return 0;
                return Math.ceil(el.getBoundingClientRect().height || el.offsetHeight || 0);
            });
            const effectiveHeaderHeight = measuredHeaderHeightPx > 0
                ? measuredHeaderHeightPx
                : finitePdfNumber(investigationmargin, 135, { min: 40, max: 500 });
            // Dynamic two-box formula: Header bottom is at (headermarginPx + effectiveHeaderHeight).
            // Main content starts exactly safeHeaderContentGapCm below Header bottom.
            const computedMainContentTopPx = Math.ceil(headermarginPx + effectiveHeaderHeight + cmToPx(safeHeaderContentGapCm));

            const renderStart = Date.now();
            const renderedPdf = await renderPdfWithFallback(page, {
                format: 'A4',
                printBackground: true,
                displayHeaderFooter: true,
                headerTemplate: `
                <html>
                    <head>
                        <style>
                            @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
                            *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
                                font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
                                -webkit-font-smoothing: antialiased;
                                -moz-osx-font-smoothing: grayscale;
                                text-rendering: optimizeLegibility;
                            }
                            *{
                                margin: 0px;
                                padding: 0px;
                                box-sizing: border-box;
                            }
                            .pdf-header-div {
                                width: ${format3 ? "100%" : "95%"}; 
                                margin:  0 auto;
                                border: ${(format3) ? "none" : "1px solid black"};
                                margin-top: ${format3 ? "0" : headermargin}cm !important;
                            }
                            .report-details {
                                margin: 0 !important;
                                padding: 0 !important;
                            }
                            .report-details-innerDiv2 {
                            width: ${format3 ? "95%" : "100%"} !important;
                            font-size: 12px;
                            margin-top: ${format3 ? headermargin : '0'}cm !important;
                            border: none !important;
                            }
                            #investDiv {
                            display: ${showInvest ? 'flex' : 'none'} !important;
                            }
                            .time-div {
                                width: 40% !important;
                            }
                            .infor-div {
                                padding-top: 1px !important;
                                padding-bottom: 1px !important;
                            }
                            .registered-div2 {
                                padding-top: 1px !important;
                                padding-bottom: 1px !important;
                            }
                        </style>
                    </head>
                    <body>
                        <div class="pdf-header-div"> 
                        ${header}
                    </div>
                    </body>
                </html>`,
                footerTemplate: `
                <html>
                    <head>
                        <style>
                           @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
                           *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
                               font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
                               -webkit-font-smoothing: antialiased;
                               -moz-osx-font-smoothing: grayscale;
                               text-rendering: optimizeLegibility;
                           }
                         *{
                               margin: 0px;
                               padding: 0px;
                               box-sizing: border-box;
                           }
                           ${cssContent}
                           .pdf-footer-div {
                           width: 92%; 
                           display: flex;
                           justify-content: center;
                           font-size: 12px; 
                           font-weight: 450; 
                           text-align: center; 
                           margin: 0px auto;
                           margin-bottom: ${footermarginPx}px;
                           }
                           .pdf-page-count {
                               position: fixed;
                               right: 14px;
                               bottom: 6px;
                               font-size: 10px;
                               color: #333;
                               white-space: nowrap;
                               line-height: 1.2;
                               pointer-events: none;
                           }
                        </style>
                    </head>
                    <body>
                <div class="pdf-footer-div">
                    ${footer}
                </div>
                <div class="pdf-page-count">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>
                    </body>
                </html>`,
                margin: { top: `${computedMainContentTopPx}px`, bottom: '175px', left: `${marginLeftPx > 0 ? marginLeftPx : 10}px`, right: `${marginRightPx > 0 ? marginRightPx : 10}px` },
            });
            updatePdfMetrics({ lastRenderMs: Date.now() - renderStart, lastPdfSizeBytes: renderedPdf.length });
            return renderedPdf;
        });

        const pdfWithBackground = (await addBackgroundToPdf(pdfBuffer, backgroundImageUrl, {
            strict: Boolean(requireLetterhead && backgroundImageUrl),
        })) || pdfBuffer;

        if (!pdfWithBackground) {
            console.error('Final PDF buffer is null');
            res.status(500).send('Failed to generate final PDF');
            return;
        }

        const nablLogoToApply = nablLogoUrl || (await resolveNablLogoForReport({
            tenantId,
            bookingId: bookingId || requestBookingId,
            reportId,
            user: res?.req?.user
        }));
        const finalPdfBuffer = (await applyNablLogoToPdf(pdfWithBackground, nablLogoToApply, nablSettings)) || pdfWithBackground;

        const finalpdfbufferwithmargin = await adjustPdfMargins(finalPdfBuffer, 0, 0);

        // Patient ka naam DB se fetch karo taaki PDF filename set ho sake
        const reportForName = await reports.findOne(
            reportId && mongoose.Types.ObjectId.isValid(reportId)
                ? { _id: reportId }
                : { bookingId: bookingId || requestBookingId }
        ).select('patientName').lean();
        const patientName = reportForName?.patientName || '';

        // ✅ FIX: Attach uploaded files from "All Cases" to the end of the PDF
        const attachmentAwareBuffer = await mergePdfWithBookingAttachments({
            pdfBuffer: finalpdfbufferwithmargin,
            tenantId,
            bookingId,
            reportId
        });

        let responsePdfBuffer = attachmentAwareBuffer;

        if (enforceSecureReportPdf) {
            responsePdfBuffer = await flattenPdfToSecureBuffer(attachmentAwareBuffer);
        }


        // Dynamically build the update object
        const updateData = {
            showInvest: showInvest,
            BoldRow: BoldRow,
            HLinred: HLinred,
            HighLow: HighLow,
            RowSpacing: parseFloat(RowSpacing),
            selectedFontSize: parseFloat(selectedFontSize),
            reportId: reportId,
            htmlContent: htmlContent,
            cssContent: cssContent,
            header: header,
            footer: footer,
            headermargin: headermargin,
            footermargin: footermargin,
            marginRight: marginRight,
            marginLeft: marginLeft,
            headerContentGap: safeHeaderContentGapCm,
            investigationmargin: investigationmargin,
            showlab: showlab,
            showdoctorfirst: showdoctorfirst,
            showdoctorsecond: showdoctorsecond,
            fileInputLab: fileInputLab,
            fileInputDoctorleft: fileInputDoctorleft,
            fileInputDoctorright: fileInputDoctorright,
            fileInputLabtext: fileInputLabtext,
            fileInputDoctorlefttext: fileInputDoctorlefttext,
            fileInputDoctorrighttext: fileInputDoctorrighttext,
            updatedAt: new Date()
        };

        // Add backgroundImageUrl to the update object only if it is not empty.
        // A franchise letterhead (and the layout it brings) is resolved on every render and
        // never saved with the report, so the lab's letterhead returns if it is removed.
        if (backgroundImageUrl && !franchiseLetterheadApplied) {
            updateData.backgroundImageUrl = backgroundImageUrl;
        }
        if (franchiseLayoutApplied) {
            delete updateData.headermargin;
            delete updateData.footermargin;
            delete updateData.marginRight;
            delete updateData.marginLeft;
            delete updateData.headerContentGap;
        }

        // Save the path to the database (only for non-selective / master downloads)
        if (!isSelectiveRequest) {
            await customization.findOneAndUpdate(
                { tenantId, bookingId }, // Query by tenantId and bookingId
                updateData,
                {
                    new: true,  // Return the updated document
                    upsert: true, // Create new record if it doesn't exist
                }
            );
        }


        res.setHeader('Content-Type', 'application/pdf');
        const pdfFilename2 = buildPdfFilename(patientName, bookingId || requestBookingId);
        res.setHeader('Content-Disposition', `attachment; filename="${pdfFilename2}"; filename*=UTF-8''${encodeURIComponent(pdfFilename2)}`);
        res.setHeader('Content-Length', responsePdfBuffer.length);
        res.end(responsePdfBuffer);

    } catch (error) {
        console.error('Error generating final PDF:', error.message);
        res.status(500).send('Error generating final PDF');
    }
}
const pdfgeneratorcontroller3 = async ({ pdfformat, layerone, tenantId, bookingId, showInvest, BoldRow, HLinred, HighLow, RowSpacing,
    selectedFontSize, reportId, htmlContent,
    cssContent, header, footer, backgroundImageUrl, headermargin, footermargin, marginRight,
    marginLeft, investigationmargin, showlab, showdoctorfirst,
    showdoctorsecond, fileInputLab, fileInputDoctorleft, fileInputDoctorright, fileInputLabtext,
    fileInputDoctorlefttext, fileInputDoctorrighttext, DownloadPdf, headerContentGap,
    showCategory = true, showTestHeading = true, isSelectiveRequest = false, nablLogoUrl = "", nablSettings = null,
    requireLetterhead = false, franchiseLetterheadApplied = false, franchiseLayoutApplied = false, res }) => {

    // investigationmargin is the measured header height. Keep the body at the user-configured gap below it.
    investigationmargin = finitePdfNumber(investigationmargin, 135, { min: 60, max: 300 });

    const format3 = pdfformat === "reportFormat3" ? true : false;

    const cmToPx = (cm) => cm * 37.795;

    let headermarginPx;
    let footermarginPx;
    let marginRightPx;
    let marginLeftPx;

    // Conversion from cm to px
    if (marginRight || marginLeft) {
        marginRightPx = cmToPx(parseFloat(marginRight));
        marginLeftPx = cmToPx(parseFloat(marginLeft));
    }

    headermarginPx = cmToPx(parseFloat(headermargin));
    footermarginPx = cmToPx(parseFloat(footermargin));
    // Safe gap range: min 0.1 cm (strict restriction against 0 or negative overlap), max 10 cm, default 1 cm
    const safeHeaderContentGapCm3 = finitePdfNumber(headerContentGap, 1, { min: 0.1, max: 10 });

    try {
        const inlinedSegments = await inlinePdfHtmlSegments({ htmlContent, header, footer });
        htmlContent = sanitizePdfHtmlContent(inlinedSegments.htmlContent);
        header = inlinedSegments.header;
        footer = inlinedSegments.footer;

        const pdfBuffer = await withQueuedPdfPage(`report-pdf:${reportId}`, async (page) => {
            const contentWithCssAndImage = `
            <html>
                <head>
                    <style>
                        @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
                        *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
                            font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
                            -webkit-font-smoothing: antialiased;
                            -moz-osx-font-smoothing: grayscale;
                            text-rendering: optimizeLegibility;
                        }
                     *{
                                margin: 0px;
                                padding: 0px;
                                box-sizing: border-box;
                            }
                        ${cssContent}
                        #measure-header-box-3 {
                            position: absolute;
                            left: -9999px;
                            top: 0;
                            width: 100%;
                            visibility: hidden;
                            pointer-events: none;
                        }
                        #measure-header-box-3 .pdf-header-div {
                            width: 95%; 
                            margin: 0 auto;
                        }
                        #measure-header-box-3 .report-details {
                            margin: 0 !important;
                            padding: 0 !important;
                        }
                        #measure-header-box-3 .report-details-innerDiv2 {
                            width: 100%;
                            font-size: 12px;
                        }
                        #measure-header-box-3 #investDiv {
                            display: ${showInvest ? 'flex' : 'none'} !important;
                        }
                        html, body {
                            margin: 0 !important;
                            padding: 0 !important;
                        }
                        .middle, .container2, .table-div, table, .section, .headings {
                            margin-top: 0 !important;
                            padding-top: 0 !important;
                        }
                        .headings h1, .headings h2, .headings h3, .headings h4, .headings h5, .headings h6, .headings p,
                        h1, h2, h3, h4, h5, h6 {
                            margin-top: 0 !important;
                        }
                        tr.page-break {
                            page-break-before: always !important;
                            break-before: page !important;
                            display: table-row !important;
                        }
                        div.page-break, .section.page-break, .section.row-page-break {
                            page-break-before: always !important;
                            break-before: page !important;
                            display: block !important;
                        }
                        .test-table > tbody > tr:not(:has(.details-row)):not(:has(.documented-content)) {
                            page-break-inside: avoid !important;
                            break-inside: avoid !important;
                        }
                        .details-row, .interpretation, .documented-content, .moreDetails {
                            page-break-inside: auto !important;
                            break-inside: auto !important;
                        }
                        .details-row tr, .documented-content tr {
                            page-break-inside: avoid !important;
                            break-inside: avoid !important;
                        }
                        .details-row p, .documented-content p, .details-row li, .documented-content li {
                            page-break-inside: avoid;
                            break-inside: avoid;
                        }
                        .headings {
                            width: 100% !important;
                            text-align: center !important;
                            margin: 6px auto !important;
                        }
                        .headings h1, .headings h2, .headings h3, .headings h4, .headings h5, .headings h6,
                        .section-heading-main, .section-heading-sub, .test-heading, .category-heading {
                            text-align: center !important;
                            margin: 0 auto !important;
                            display: block !important;
                            width: 100% !important;
                        }
                        .wrong i, .delete-btn i {
                            display: none;
                        }
                        ${(showCategory === false || showCategory === 'false') ? `
                        .headings h2, .section-heading-main, .category-heading {
                            display: none !important;
                        }
                        ` : ''}
                        ${(showTestHeading === false || showTestHeading === 'false') ? `
                        .headings h3, .headings h4, .section-heading-sub, .test-heading {
                            display: none !important;
                        }
                        ` : ''}
                        ${((showCategory === false || showCategory === 'false') && (showTestHeading === false || showTestHeading === 'false')) ? `
                        .headings {
                            display: none !important;
                            margin: 0 !important;
                            padding: 0 !important;
                        }
                        .section-heading-row, .section-heading-cell, .section-heading-wrap {
                            display: none !important;
                        }
                        ` : ''}
                        tr, th, td, table td, table th, .high-low, .unit, .reference,
                        .details-row, .details-row *,
                        .documented-content, .documented-content *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6),
                        .interpretation, .interpretation *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6),
                        .moreDetails, .moreDetails *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6) {
                            font-size: ${selectedFontSize}px !important;
                            line-height: 1.35 !important;
                        }
                        .test-name, .test-name * {
                            font-size: ${Number(selectedFontSize) + 4}px !important;
                        }
                        .multi-test-name {
                            font-weight: 700 !important;
                            text-decoration: underline !important;
                            display: inline-block !important;
                        }
                        .multi-test-row td.test-name {
                            padding-left: 0 !important;
                            text-indent: 0 !important;
                        }
                        .parameter-row td.test-name,
                        .parameter-name,
                        td.parameter-name {
                            padding-left: 20px !important;
                        }
                        .documented-content h1, .interpretation h1 { font-size: ${Number(selectedFontSize) + 4}px !important; font-weight: bold !important; margin: 6px 0 !important; }
                        .documented-content h2, .interpretation h2 { font-size: ${Number(selectedFontSize) + 3}px !important; font-weight: bold !important; margin: 5px 0 !important; }
                        .documented-content h3, .interpretation h3 { font-size: ${Number(selectedFontSize) + 2}px !important; font-weight: bold !important; margin: 4px 0 !important; }
                        .documented-content h4, .interpretation h4 { font-size: ${Number(selectedFontSize) + 1}px !important; font-weight: bold !important; margin: 3px 0 !important; }
                        .documented-content, .interpretation, .moreDetails {
                            overflow-x: hidden !important;
                            word-wrap: break-word !important;
                            overflow-wrap: break-word !important;
                        }
                        .documented-content table, .interpretation table {
                            border-collapse: collapse !important;
                            width: 100% !important;
                            max-width: 100% !important;
                            table-layout: auto !important;
                            margin: 4px 0 !important;
                        }
                        .documented-content table td, .documented-content table th,
                        .interpretation table td, .interpretation table th {
                            border: 1px solid #d0d0d0 !important;
                            padding: 3px 5px !important;
                            word-break: break-word !important;
                        }
                        .documented-content figure.table, .interpretation figure.table {
                            width: 100% !important;
                            max-width: 100% !important;
                            margin: 4px 0 !important;
                            display: block !important;
                        }
                        .documented-content img, .interpretation img, .moreDetails img {
                            max-width: 100% !important;
                            height: auto !important;
                            display: block !important;
                            margin: 4px auto !important;
                        }
                        td {
                            padding-top: ${parseFloat(RowSpacing) / 2}px !important;
                            padding-bottom: ${parseFloat(RowSpacing) / 2}px !important;
                        }
                        td .HL span {
                        display: ${HighLow ? 'block' : 'none'};
                        }
                        .high-low .HL span {
                        color: ${HLinred ? 'red' : 'black'} !important;
                        }
                        .BoldRow td.high-low, .BoldRow td.high-low .cell-edit {
                        color: ${HLinred ? '#9b111e' : 'inherit'} !important;
                        }
                        .BoldRow {
                        font-weight: ${BoldRow ? 'bold' : '400'} !important; 
                        }
                        .deletion {
                        display: none !important;
                        }
                        td.wrong {
                        display: none !important;
                        }
                        .methods {
                            font-size: ${Math.max(8, selectedFontSize - 3)}px !important;
                            color: #565656 !important;
                            margin-top: 2px !important;
                        }
                                        table {
                width: 98% !important;
                margin: 0 auto !important;
            }
                    </style>
                </head>
                <body>
                    <div id="measure-header-box-3">
                        <div class="pdf-header-div">
                            ${header}
                        </div>
                    </div>
                    <div class="middle">
                    ${htmlContent}
                    </div>
                </body>
            </html>`;

            await page.setContent(contentWithCssAndImage, { waitUntil: 'domcontentloaded', timeout: pdfContentLoadTimeout });
            await waitForPdfDocumentReady(page);

            // Measure actual rendered header height in the A4 viewport
            const measuredHeaderHeightPx = await page.evaluate(() => {
                const el = document.querySelector('#measure-header-box-3 .pdf-header-div');
                if (!el) return 0;
                return Math.ceil(el.getBoundingClientRect().height || el.offsetHeight || 0);
            });
            const effectiveHeaderHeight = measuredHeaderHeightPx > 0
                ? measuredHeaderHeightPx
                : finitePdfNumber(investigationmargin, 135, { min: 40, max: 500 });
            // Dynamic two-box formula: Header bottom is at (headermarginPx + effectiveHeaderHeight).
            // Main content starts exactly safeHeaderContentGapCm3 below Header bottom.
            const computedMainContentTopPx3 = Math.ceil(headermarginPx + effectiveHeaderHeight + cmToPx(safeHeaderContentGapCm3));

            const renderStart = Date.now();
            const renderedPdf = await renderPdfWithFallback(page, {
                format: 'A4',
                printBackground: true,
                displayHeaderFooter: true,
                headerTemplate: `
                <html>
                    <head>
                        <style>
                            @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
                            *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
                                font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
                                -webkit-font-smoothing: antialiased;
                                -moz-osx-font-smoothing: grayscale;
                                text-rendering: optimizeLegibility;
                            }
                            *{
                                margin: 0px;
                                padding: 0px;
                                box-sizing: border-box;
                            }
                            .pdf-header-div {
                                width: 95%; 
                                margin:  0 auto;
                                margin-top: ${format3 ? "0" : headermargin}cm !important;
                            }
                            .report-details {
                                margin: 0 !important;
                                padding: 0 !important;
                            }
                            .report-details-innerDiv2 {
                            width: 100%;
                            font-size: 12px;
                            }
                            #investDiv {
                            display: ${showInvest ? 'flex' : 'none'} !important;
                            }
                            .infor-div {
                                padding-top: 1px !important;
                                padding-bottom: 1px !important;
                            }
                            .registered-div2 {
                                padding-top: 1px !important;
                                padding-bottom: 1px !important;
                            }
                        </style>
                    </head>
                    <body>
                        <div class="pdf-header-div"> 
                        ${header}
                    </div>
                    </body>
                </html>`,
                footerTemplate: `
                <html>
                    <head>
                        <style>
                           @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
                           *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
                               font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
                               -webkit-font-smoothing: antialiased;
                               -moz-osx-font-smoothing: grayscale;
                               text-rendering: optimizeLegibility;
                           }
                         *{
                               margin: 0px;
                               padding: 0px;
                               box-sizing: border-box;
                           }
                           ${cssContent}
                           .pdf-footer-div {
                           width: 92%; 
                           display: flex;
                           justify-content: center;
                           font-size: 12px; 
                           font-weight: 450; 
                           text-align: center; 
                           margin: 0px auto;
                           margin-bottom: ${footermarginPx}px;
                           }
                           .pdf-page-count {
                               position: fixed;
                               right: 14px;
                               bottom: 6px;
                               font-size: 10px;
                               color: #333;
                               white-space: nowrap;
                               line-height: 1.2;
                               pointer-events: none;
                           }
                        </style>
                    </head>
                    <body>
                <div class="pdf-footer-div">
                    ${footer}
                </div>
                <div class="pdf-page-count">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>
                    </body>
                </html>`,
                margin: { top: `${computedMainContentTopPx3}px`, bottom: '175px', left: `${marginLeftPx > 0 ? marginLeftPx : 10}px`, right: `${marginRightPx > 0 ? marginRightPx : 10}px` },
            });
            updatePdfMetrics({ lastRenderMs: Date.now() - renderStart, lastPdfSizeBytes: renderedPdf.length });
            return renderedPdf;
        });

        const pdfWithBackground = (await addBackgroundToPdf(pdfBuffer, backgroundImageUrl, {
            strict: Boolean(requireLetterhead && backgroundImageUrl),
        })) || pdfBuffer;

        if (!pdfWithBackground) {
            console.error('Final PDF buffer is null');
            res.status(500).send('Failed to generate final PDF');
            return;
        }

        const nablLogoToApply = nablLogoUrl || (await resolveNablLogoForReport({
            tenantId,
            bookingId,
            reportId,
            user: res?.req?.user
        }));
        const finalPdfBuffer = (await applyNablLogoToPdf(pdfWithBackground, nablLogoToApply, nablSettings)) || pdfWithBackground;

        const finalpdfbufferwithmargin = await adjustPdfMargins(finalPdfBuffer, 0, 0);

        // ✅ FIX: Attach uploaded files from "All Cases" to the end of the PDF
        const attachmentAwareBuffer = await mergePdfWithBookingAttachments({
            pdfBuffer: finalpdfbufferwithmargin,
            tenantId,
            bookingId,
            reportId
        });

        let responsePdfBuffer = attachmentAwareBuffer;

        if (enforceSecureReportPdf) {
            responsePdfBuffer = await flattenPdfToSecureBuffer(attachmentAwareBuffer);
        }


        // Dynamically build the update object
        const updateData = {
            showInvest: showInvest,
            BoldRow: BoldRow,
            HLinred: HLinred,
            HighLow: HighLow,
            RowSpacing: parseFloat(RowSpacing),
            selectedFontSize: parseFloat(selectedFontSize),
            reportId: reportId,
            htmlContent: htmlContent,
            cssContent: cssContent,
            header: header,
            footer: footer,
            headermargin: headermargin,
            footermargin: footermargin,
            marginRight: marginRight,
            marginLeft: marginLeft,
            headerContentGap: safeHeaderContentGapCm3,
            investigationmargin: investigationmargin,
            showlab: showlab,
            showdoctorfirst: showdoctorfirst,
            showdoctorsecond: showdoctorsecond,
            fileInputLab: fileInputLab,
            fileInputDoctorleft: fileInputDoctorleft,
            fileInputDoctorright: fileInputDoctorright,
            fileInputLabtext: fileInputLabtext,
            fileInputDoctorlefttext: fileInputDoctorlefttext,
            fileInputDoctorrighttext: fileInputDoctorrighttext,
            updatedAt: new Date()
        };

        // Add backgroundImageUrl to the update object only if it is not empty.
        // A franchise letterhead (and the layout it brings) is resolved on every render and
        // never saved with the report, so the lab's letterhead returns if it is removed.
        if (backgroundImageUrl && !franchiseLetterheadApplied) {
            updateData.backgroundImageUrl = backgroundImageUrl;
        }
        if (franchiseLayoutApplied) {
            delete updateData.headermargin;
            delete updateData.footermargin;
            delete updateData.marginRight;
            delete updateData.marginLeft;
            delete updateData.headerContentGap;
        }

        // Save the path to the database (only for non-selective / master downloads)
        if (!isSelectiveRequest) {
            await customization.findOneAndUpdate(
                { tenantId, bookingId }, // Query by tenantId and bookingId
                updateData,
                {
                    new: true,  // Return the updated document
                    upsert: true, // Create new record if it doesn't exist
                }
            );
        }


        // Patient ka naam DB se fetch karo filename ke liye
        const reportForName3 = await reports.findOne(
            reportId && mongoose.Types.ObjectId.isValid(reportId)
                ? { _id: reportId }
                : { bookingId: bookingId }
        ).select('patientName').lean();
        const patientName3 = reportForName3?.patientName || '';

        res.setHeader('Content-Type', 'application/pdf');
        const pdfFilename3 = buildPdfFilename(patientName3, bookingId);
        res.setHeader('Content-Disposition', `attachment; filename="${pdfFilename3}"; filename*=UTF-8''${encodeURIComponent(pdfFilename3)}`);
        res.setHeader('Content-Length', responsePdfBuffer.length);
        res.end(responsePdfBuffer);

    } catch (error) {
        console.error('Error generating final PDF:', error.message);
        console.error('Error generating final PDF:', error.message, error.stack);
        res.status(500).send('Error generating final PDF');
    }
}

/**
 * Verifies if the authenticated portal user is eligible to generate or download reports.
 * If the portal wallet balance is negative (< 0), report downloads are restricted
 * until the wallet is recharged. Admin & superAdmin portals are exempt.
 */
async function checkReportDownloadEligibility(reqUser, bookingId = null) {
    if (!reqUser) {
        return { allowed: false, statusCode: 401, message: 'Authentication required.' };
    }

    // Admins / SuperAdmins are exempt (lab owners do not operate on prepaid limits)
    if (isAdminActor(reqUser)) {
        return { allowed: true };
    }

    // If a specific bookingId is provided, check the booking's franchisee wallet
    if (bookingId) {
        try {
            const booking = await newBooking.findById(bookingId).select('subFranchiseeId createdBy').lean();
            if (booking) {
                const franchiseeRef = booking.subFranchiseeId || booking.createdBy;
                if (franchiseeRef) {
                    const franchiseeUser = await User.findById(franchiseeRef).select('bookingWallet fullName role').lean();
                    if (franchiseeUser && !isAdminActor(franchiseeUser)) {
                        const franchiseeBal = Number(franchiseeUser.bookingWallet || 0);
                        if (franchiseeBal < 0) {
                            const negativeAmount = Math.abs(franchiseeBal).toFixed(2);
                            return {
                                allowed: false,
                                statusCode: 403,
                                walletBalance: franchiseeBal,
                                message: `Report download restricted. Franchisee (${franchiseeUser.fullName || 'Franchise'}) account balance is negative (-₹${negativeAmount}). Reports can only be downloaded when account balance is positive. Please recharge the franchisee account first.`
                            };
                        }
                    }
                }
            }
        } catch (bLookupErr) {
            console.warn('Booking franchisee wallet check error in pdfgenerator:', bLookupErr.message);
        }
    }

    const effectiveUserId = (reqUser.role === 'staff' && reqUser.parentUser)
        ? reqUser.parentUser
        : reqUser._id;

    if (!effectiveUserId) {
        return { allowed: false, statusCode: 400, message: 'Invalid portal account.' };
    }

    // Always fetch fresh real-time record from database to prevent stale cache bypass
    const portalUser = await User.findById(effectiveUserId)
        .select('bookingWallet role fullName username parentRole parentUser')
        .lean();

    if (!portalUser) {
        return { allowed: false, statusCode: 404, message: 'Portal account not found.' };
    }

    if (isAdminActor(portalUser)) {
        return { allowed: true };
    }

    const currentBalance = Number(portalUser.bookingWallet || 0);
    if (currentBalance < 0) {
        const negativeAmount = Math.abs(currentBalance).toFixed(2);
        return {
            allowed: false,
            statusCode: 403,
            walletBalance: currentBalance,
            message: `Report download restricted. Your wallet balance is negative (-₹${negativeAmount}). Please recharge your wallet first to download reports.`
        };
    }

    return { allowed: true, walletBalance: currentBalance };
}

const getpdfcontroller = async (req, res) => {
    // ------------------------------------------------------------------
    // Strict restriction: Prevent report generation/download if the
    // portal's or franchisee's wallet balance is negative (< 0).
    // ------------------------------------------------------------------
    const targetBookingId = req.body?.bookingId || req.query?.bookingId || req.params?.bookingId;
    const eligibility = await checkReportDownloadEligibility(req.user, targetBookingId);
    if (!eligibility.allowed) {
        return res.status(eligibility.statusCode || 403).json({
            success: false,
            restricted: true,
            code: 'NEGATIVE_WALLET_BALANCE',
            walletBalance: eligibility.walletBalance,
            message: eligibility.message
        });
    }

    const { value1, checkBox, htmlContent, cssContent, header, footer, backgroundImageUrl,
        headermargin, footermargin, marginRight, marginLeft, selectedFontSize, RowSpacing, HighLow,
        HLinred, BoldRow, showInvest, DownloadPdf, investigationmargin, showlab, showdoctorfirst,
        showdoctorsecond, fileInputLab, fileInputDoctorleft, fileInputDoctorright, fileInputLabtext,
        fileInputDoctorlefttext, fileInputDoctorrighttext, bookingId, format, headerContentGap,
        auditAction, printAction, showCategory, showTestHeading,
        selectedItems, filteredTests, filteredPanels, filteredPackages } = req.body;

    // ------------------------------------------------------------------
    // Report print / download audit trail.
    // Only an explicit download/print request is audited (a bare preview
    // render must never mark a report as downloaded). `auditAction` is sent
    // by the listing pages, `DownloadPdf` is the legacy download flag.
    // ------------------------------------------------------------------
    const requestedAuditAction = (() => {
        const raw = String(auditAction ?? printAction ?? "").trim().toUpperCase();
        if (raw === "PRINT" || raw === "DOWNLOAD") return raw;
        return DownloadPdf ? "DOWNLOAD" : "";
    })();

    let pdfformat;
    const tid = getTenantIdFromUser(req.user);
    let userId;
    if (req.user?.role === 'staff') {
        userId = req.user.parentUser;
    } else {
        userId = req.user?._id;
    }

    try {
        // Attempt to fetch data from the database
        const pdfContext = await resolveUserPdfContext({ value1, bookingId, tenantId: tid });
        // Same format for every role: the lab's (see resolveLabPdfFormat).
        pdfformat = await resolveLabPdfFormat(req.user, pdfContext.resolvedTenantId || tid);
        const labNablUser = getLabNablUserContext(req.user) || { tenantId: pdfContext.resolvedTenantId || tid };
        const [gettingcustomization, defaultSettings] = await Promise.all([
            customization.findOne({ tenantId: tid, bookingId: pdfContext.resolvedBookingId }).lean(),
            defaultpdfsetting.findOne({ tenantId: tid }).lean(),
        ]);
        // console.log("Fetched customization from DB:", gettingcustomization);
        const resolvedBackgroundImageUrl = await resolveLetterheadBackgroundImage({
            tenantId: tid,
            backgroundImageUrl,
            customizationBackgroundImageUrl: gettingcustomization?.backgroundImageUrl,
        });

        // Franchise letterhead: replaces the lab's whenever the PDF carries a letterhead.
        // Print Settings (lab only) can preview the lab letterhead on a franchise report
        // (ignoreFranchiseLetterhead) or a chosen franchisee's letterhead (previewFranchiseLetterhead).
        const isLabActor = isAdminActor(req.user);
        const ignoreFranchiseLetterhead = isLabActor && parseBooleanSetting(req.body?.ignoreFranchiseLetterhead, false);
        const previewFranchiseeId = isLabActor ? String(req.body?.previewFranchiseLetterhead || "").trim() : "";
        const franchiseLetterhead = (checkBox || DownloadPdf || ignoreFranchiseLetterhead)
            ? null
            : await resolveFranchiseLetterheadOverride({
                tenantId: pdfContext.resolvedTenantId || tid,
                bookingId: pdfContext.resolvedBookingId || bookingId,
                reportId: pdfContext.resolvedReportId,
                previewFranchiseeId,
            });

        // Selective report download filter:
        let resolvedHtmlContent = htmlContent || gettingcustomization?.htmlContent || "";
        let resolvedHeader = header || gettingcustomization?.header || "";

        const isSelectiveRequest = Boolean(
            (Array.isArray(selectedItems) && selectedItems.length > 0) ||
            (Array.isArray(filteredTests) && filteredTests.length > 0) ||
            (Array.isArray(filteredPanels) && filteredPanels.length > 0) ||
            (Array.isArray(filteredPackages) && filteredPackages.length > 0)
        );

        let reportDoc = null;
        if (!hasPdfMarkup(resolvedHtmlContent) || !resolvedHtmlContent.includes('<table') || !hasPdfMarkup(resolvedHeader)) {
            reportDoc = await reports.findOne(
                pdfContext.resolvedReportId && mongoose.Types.ObjectId.isValid(pdfContext.resolvedReportId)
                    ? { _id: pdfContext.resolvedReportId }
                    : { bookingId: pdfContext.resolvedBookingId || bookingId }
            ).lean();
        }

        // Fallback reconstruction if htmlContent is empty or lacks table structure
        if ((!hasPdfMarkup(resolvedHtmlContent) || !resolvedHtmlContent.includes('<table')) && reportDoc?.CategoryAndTest?.length > 0) {
            resolvedHtmlContent = buildHtmlFromReport(reportDoc);
        }

        // Fallback reconstruction if header is empty
        if (!hasPdfMarkup(resolvedHeader) && reportDoc) {
            resolvedHeader = buildHeaderFromReport(reportDoc);
        }

        // Format 5: the engine needs Format 5 markup. Bulk-booking reports (and reports
        // the admin never opened on the Format 5 page) only carry legacy markup, which
        // breaks the PDF for franchisee / child users — rebuild it from the report data
        // (before any selective filtering so the selection still applies).
        let format5FooterOverride = "";
        if (pdfformat === "reportFormat5") {
            const ensured = await ensureFormat5Snapshot({
                htmlContent: resolvedHtmlContent,
                header: resolvedHeader,
                footer: footer || gettingcustomization?.footer || "",
                reportId: pdfContext.resolvedReportId,
                bookingId: pdfContext.resolvedBookingId || bookingId,
                tenantId: pdfContext.resolvedTenantId || tid,
                origin: resolveRequestOrigin(req),
            });
            resolvedHtmlContent = ensured.htmlContent;
            resolvedHeader = ensured.header;
            if (ensured.rebuilt) format5FooterOverride = ensured.footer;
        }

        if (isSelectiveRequest) {
            const expandedPackages = await expandPackageSelection({
                packages: filteredPackages,
                tenantId: pdfContext.resolvedTenantId || tid,
                bookingId: pdfContext.resolvedBookingId || bookingId,
            });
            const filteredResult = filterHtmlContentBySelection({
                htmlContent: resolvedHtmlContent,
                header: resolvedHeader,
                selectedItems,
                filteredTests,
                filteredPanels,
                filteredPackages,
                packagePanels: expandedPackages.panels,
                packageTests: expandedPackages.tests,
                categorizedPDF: pdfContext.categorizedPDF
            });
            resolvedHtmlContent = filteredResult.htmlContent;
            resolvedHeader = filteredResult.header;
        } else if (resolvedHtmlContent) {
            // Apply page breaks according to categorizedPDF for full reports
            resolvedHtmlContent = normalizeSectionPageBreaks(resolvedHtmlContent, pdfContext.categorizedPDF);
        }

        resolvedHtmlContent = sanitizePdfHtmlContent(resolvedHtmlContent);

        const resolvedNablLogoUrl = await resolveNablLogoForReport({
            tenantId: pdfContext.resolvedTenantId || tid,
            bookingId: pdfContext.resolvedBookingId || bookingId,
            reportId: pdfContext.resolvedReportId,
            // Format 5: always the lab's logo, whoever downloads (same as the Format 5 page)
            user: pdfformat === "reportFormat5" ? labNablUser : req.user
        });

        // PDF generation must not create a settings row. A missing row should
        // remain distinguishable from a row containing saved tenant settings.
        let mergedValues;

        if (checkBox || DownloadPdf) {
            // Define fallback logic to prioritize database values first
            mergedValues = {
                pdfformat: pdfformat,
                tenantId: pdfContext.resolvedTenantId || tid, // ✅ Added tenantId
                showInvest: defaultSettings?.showInvest ?? gettingcustomization?.showInvest ?? true,
                BoldRow: defaultSettings?.BoldRow ?? gettingcustomization?.BoldRow ?? true,
                HLinred: defaultSettings?.HLinred ?? gettingcustomization?.HLinred ?? false,
                HighLow: defaultSettings?.HighLow ?? gettingcustomization?.HighLow ?? false,
                RowSpacing: defaultSettings?.RowSpacing ?? gettingcustomization?.RowSpacing ?? 3,
                selectedFontSize: defaultSettings?.selectedFontSize ?? gettingcustomization?.selectedFontSize ?? 10,
                reportId: pdfContext.resolvedReportId,
                bookingId: pdfContext.resolvedBookingId || gettingcustomization?.bookingId || "",
                htmlContent: resolvedHtmlContent,
                cssContent: cssContent || gettingcustomization?.cssContent || "",
                header: resolvedHeader,
                footer: footer || gettingcustomization?.footer || "",
                headermargin: (headermargin !== undefined && headermargin !== null && headermargin !== "")
                    ? String(headermargin)
                    : (defaultSettings?.headermargin ?? gettingcustomization?.headermargin ?? "2.8"),
                footermargin: (footermargin !== undefined && footermargin !== null && footermargin !== "")
                    ? String(footermargin)
                    : (defaultSettings?.footermargin ?? gettingcustomization?.footermargin ?? "1"),
                marginRight: (marginRight !== undefined && marginRight !== null && marginRight !== "")
                    ? String(marginRight)
                    : (defaultSettings?.marginRight ?? gettingcustomization?.marginRight ?? "0"),
                marginLeft: (marginLeft !== undefined && marginLeft !== null && marginLeft !== "")
                    ? String(marginLeft)
                    : (defaultSettings?.marginLeft ?? gettingcustomization?.marginLeft ?? "0"),
                investigationmargin: investigationmargin || gettingcustomization?.investigationmargin || defaultSettings?.investigationmargin || 135,
                showlab: showlab ?? gettingcustomization?.showlab ?? false,
                showdoctorfirst: showdoctorfirst ?? gettingcustomization?.showdoctorfirst ?? true,
                showdoctorsecond: showdoctorsecond ?? gettingcustomization?.showdoctorsecond ?? true,
                fileInputLab: fileInputLab || gettingcustomization?.fileInputLab || "",
                fileInputDoctorleft: fileInputDoctorleft || gettingcustomization?.fileInputDoctorleft || "",
                fileInputDoctorright: fileInputDoctorright || gettingcustomization?.fileInputDoctorright || "",
                fileInputLabtext: fileInputLabtext || gettingcustomization?.fileInputLabtext || "",
                fileInputDoctorlefttext: fileInputDoctorlefttext || gettingcustomization?.fileInputDoctorlefttext || "",
                fileInputDoctorrighttext: fileInputDoctorrighttext || gettingcustomization?.fileInputDoctorrighttext || "",
                headerContentGap: headerContentGap !== undefined && headerContentGap !== null && headerContentGap !== ""
                    ? Number(headerContentGap)
                    : (defaultSettings?.headerContentGap ?? gettingcustomization?.headerContentGap ?? 1),
                showCategory: parseBooleanSetting(
                    showCategory !== undefined ? showCategory : (defaultSettings?.showCategory ?? gettingcustomization?.showCategory),
                    true
                ),
                showTestHeading: parseBooleanSetting(
                    showTestHeading !== undefined ? showTestHeading : (defaultSettings?.showTestHeading ?? gettingcustomization?.showTestHeading),
                    true
                ),
                DownloadPdf: Boolean(DownloadPdf),
                format: format || gettingcustomization?.format || "",
                isSelectiveRequest,
                res
            };
        } else {
            // Define fallback logic to prioritize database values first
            mergedValues = {
                pdfformat: pdfformat,
                tenantId: pdfContext.resolvedTenantId || tid, // ✅ Added tenantId
                showInvest: defaultSettings?.showInvest ?? gettingcustomization?.showInvest ?? true,
                BoldRow: defaultSettings?.BoldRow ?? gettingcustomization?.BoldRow ?? true,
                HLinred: defaultSettings?.HLinred ?? gettingcustomization?.HLinred ?? false,
                HighLow: defaultSettings?.HighLow ?? gettingcustomization?.HighLow ?? false,
                RowSpacing: defaultSettings?.RowSpacing ?? gettingcustomization?.RowSpacing ?? 3,
                selectedFontSize: defaultSettings?.selectedFontSize ?? gettingcustomization?.selectedFontSize ?? 10,
                reportId: pdfContext.resolvedReportId,
                bookingId: pdfContext.resolvedBookingId || gettingcustomization?.bookingId || "",
                htmlContent: resolvedHtmlContent, // Priority: Request/Selective > Database > Default
                cssContent: cssContent || gettingcustomization?.cssContent || "",
                header: resolvedHeader,
                footer: footer || gettingcustomization?.footer || "",
                backgroundImageUrl: resolvedBackgroundImageUrl,
                headermargin: (headermargin !== undefined && headermargin !== null && headermargin !== "")
                    ? String(headermargin)
                    : (defaultSettings?.headermargin ?? gettingcustomization?.headermargin ?? "2.8"),
                footermargin: (footermargin !== undefined && footermargin !== null && footermargin !== "")
                    ? String(footermargin)
                    : (defaultSettings?.footermargin ?? gettingcustomization?.footermargin ?? "1"),
                marginRight: (marginRight !== undefined && marginRight !== null && marginRight !== "")
                    ? String(marginRight)
                    : (defaultSettings?.marginRight ?? gettingcustomization?.marginRight ?? "0"),
                marginLeft: (marginLeft !== undefined && marginLeft !== null && marginLeft !== "")
                    ? String(marginLeft)
                    : (defaultSettings?.marginLeft ?? gettingcustomization?.marginLeft ?? "0"),
                investigationmargin: investigationmargin || gettingcustomization?.investigationmargin || defaultSettings?.investigationmargin || 135,
                showlab: showlab ?? gettingcustomization?.showlab ?? false,
                showdoctorfirst: showdoctorfirst ?? gettingcustomization?.showdoctorfirst ?? true,
                showdoctorsecond: showdoctorsecond ?? gettingcustomization?.showdoctorsecond ?? true,
                fileInputLab: fileInputLab || gettingcustomization?.fileInputLab || "",
                fileInputDoctorleft: fileInputDoctorleft || gettingcustomization?.fileInputDoctorleft || "",
                fileInputDoctorright: fileInputDoctorright || gettingcustomization?.fileInputDoctorright || "",
                fileInputLabtext: fileInputLabtext || gettingcustomization?.fileInputLabtext || "",
                fileInputDoctorlefttext: fileInputDoctorlefttext || gettingcustomization?.fileInputDoctorlefttext || "",
                fileInputDoctorrighttext: fileInputDoctorrighttext || gettingcustomization?.fileInputDoctorrighttext || "",
                headerContentGap: headerContentGap !== undefined && headerContentGap !== null && headerContentGap !== ""
                    ? Number(headerContentGap)
                    : (defaultSettings?.headerContentGap ?? gettingcustomization?.headerContentGap ?? 1),
                showCategory: parseBooleanSetting(
                    showCategory !== undefined ? showCategory : (defaultSettings?.showCategory ?? gettingcustomization?.showCategory),
                    true
                ),
                showTestHeading: parseBooleanSetting(
                    showTestHeading !== undefined ? showTestHeading : (defaultSettings?.showTestHeading ?? gettingcustomization?.showTestHeading),
                    true
                ),
                DownloadPdf: Boolean(DownloadPdf),
                format: format || gettingcustomization?.format || "",
                isSelectiveRequest,
                res
            };
        }

        if (req.user?.tenantId?.modelType === "1layer") {
            mergedValues.showInvest = false;
            mergedValues.layerone = true;
        }
        mergedValues.nablLogoUrl = resolvedNablLogoUrl;
        mergedValues.nablSettings = buildNablSettings(req.body, defaultSettings);
        applyFranchiseLetterheadToValues(mergedValues, franchiseLetterhead);

        // Audit helper: only records when the request was an explicit
        // download/print AND the PDF was actually delivered (never on 4xx/5xx).
        const recordAuditIfDelivered = async () => {
            if (!requestedAuditAction || res.statusCode >= 400) {
                return;
            }
            await recordReportPrintAudit({
                tenantId: pdfContext.resolvedTenantId || tid,
                bookingId: mergedValues.bookingId,
                reportId: pdfContext.resolvedReportId,
                user: req.user,
                action: requestedAuditAction
            });
        };

        if (mergedValues.pdfformat === "reportFormat5") {
            if (format5FooterOverride) mergedValues.footer = format5FooterOverride;
            // Settings exactly as the Format 5 page resolves them, so a download that only
            // names the report (All Reports, any role) matches the Format 5 page PDF.
            const format5Settings = resolveFormat5RenderSettings({
                body: req.body,
                defaultSettings,
                customizationDoc: gettingcustomization,
            });
            await generateReportFormat5Pdf(
                {
                    ...mergedValues,
                    ...format5Settings,
                    // A franchise letterhead's own layout wins over the lab's settings.
                    ...(franchiseLetterhead?.layout || {}),
                    checkBox: Boolean(checkBox),
                    user: labNablUser,
                    origin: resolveRequestOrigin(req),
                },
                getFormat5PdfDeps()
            );
            await recordAuditIfDelivered();
            return;
        }

        if (mergedValues.pdfformat === "reportFormat4") {
            await pdfgeneratorcontroller3(mergedValues);
            await recordAuditIfDelivered();
            return;
        }

        // Generate the PDF with merged values
        await pdfgeneratorcontroller2(mergedValues);
        await recordAuditIfDelivered();

    } catch (error) {
        console.error('Error fetching PDF:', error.message);
        if (!res.headersSent) {
            res.status(error?.statusCode || 500).json({ message: error?.statusCode ? error.message : 'Error fetching PDF', error: error.message });
        }
    }
};

const saveOrUpdatePdfSetting = async ({
    tenantId,
    createdBy,
    headermargin,
    footermargin,
    marginRight,
    marginLeft,
    investigationmargin,
    showInvest,
    BoldRow,
    HLinred,
    HighLow,
    RowSpacing,
    selectedFontSize,
    headerContentGap,
    showCategory,
    showTestHeading,
    nablLogoWidth,
    nablLogoHeight,
    nablLogoX,
    nablLogoY,
    nablLogoPosition,
    nablLogoPageOption,
    nablLogoVisible,
}) => {
    try {
        // tenantId के आधार पर रिकॉर्ड खोजें
        let existingSetting = await defaultpdfsetting.findOne({ tenantId });

        if (!existingSetting) {
            // अगर नहीं मिला तो नया डॉक्यूमेंट बनाएँ
            const newSetting = await defaultpdfsetting.create({
                tenantId,
                createdBy,
                headermargin,
                footermargin,
                marginRight,
                marginLeft,
                investigationmargin,
                showInvest,
                BoldRow,
                HLinred,
                HighLow,
                RowSpacing,
                selectedFontSize,
                headerContentGap,
                showCategory,
                showTestHeading,
                nablLogoWidth,
                nablLogoHeight,
                nablLogoX,
                nablLogoY,
                nablLogoPosition,
                nablLogoPageOption,
                nablLogoVisible,
            });

            return newSetting;
        } else {
            // अगर मिला तो सिर्फ बदले हुए फ़ील्ड्स अपडेट करें
            let isChanged = false;

            const fields = {
                headermargin,
                footermargin,
                marginRight,
                marginLeft,
                investigationmargin,
                showInvest,
                BoldRow,
                HLinred,
                HighLow,
                RowSpacing,
                selectedFontSize,
                headerContentGap,
                showCategory,
                showTestHeading,
                nablLogoWidth,
                nablLogoHeight,
                nablLogoX,
                nablLogoY,
                nablLogoPosition,
                nablLogoPageOption,
                nablLogoVisible,
            };

            for (let key in fields) {
                if (
                    fields[key] !== undefined &&
                    fields[key] !== existingSetting[key]
                ) {
                    existingSetting[key] = fields[key];
                    isChanged = true;
                }
            }

            if (isChanged) {
                await existingSetting.save();
                return existingSetting;
            } else {
                return existingSetting;
            }
        }
    } catch (error) {
        console.error(error.message);
        throw new Error("Server Error");

    }
};

// Backend API endpoint for merging PDFs
const mergePdfsController = async (req, res) => {
    // ------------------------------------------------------------------
    // Strict restriction: Prevent merged report download if the
    // portal's wallet balance is negative (< 0).
    // ------------------------------------------------------------------
    const eligibility = await checkReportDownloadEligibility(req.user);
    if (!eligibility.allowed) {
        return res.status(eligibility.statusCode || 403).json({
            success: false,
            restricted: true,
            code: 'NEGATIVE_WALLET_BALANCE',
            walletBalance: eligibility.walletBalance,
            message: eligibility.message
        });
    }

    const { reportIds, checkBox } = req.body;

    if (!reportIds || !Array.isArray(reportIds) || reportIds.length < 2) {
        return res.status(400).json({
            message: 'Please provide at least 2 report IDs to merge'
        });
    }

    try {
        // Create a new PDF document
        const mergedPdf = await PDFDocument.create();

        // Same lab-level format / settings for every report of the merge (see getpdfcontroller)
        const tid = getTenantIdFromUser(req.user);
        const [labPdfFormat, tenantDefaultSettings] = await Promise.all([
            resolveLabPdfFormat(req.user, tid),
            defaultpdfsetting.findOne({ tenantId: tid }).lean(),
        ]);
        const labNablUser = getLabNablUserContext(req.user) || { tenantId: tid };
        const requestOrigin = resolveRequestOrigin(req);
        const isLayerOneTenant = req.user?.tenantId?.modelType === "1layer";

        // Loop through each reportId and generate PDF
        for (let reportId of reportIds) {
            try {
                const reportDoc = mongoose.Types.ObjectId.isValid(String(reportId))
                    ? await reports.findOne({ _id: reportId, ...(tid ? { tenantId: tid } : {}) })
                        .select("tenantId bookingId categorizedPDF")
                        .lean()
                    : null;
                const reportTenantId = reportDoc?.tenantId || tid;
                const reportBookingId = reportDoc?.bookingId || "";

                // Same customization a single download uses (by booking), then by report id
                let gettingcustomization = reportBookingId
                    ? await customization.findOne({ tenantId: tid, bookingId: reportBookingId }).lean()
                    : null;
                if (!gettingcustomization) {
                    gettingcustomization = await customization.findOne({ reportId, tenantId: tid }).lean();
                }

                // Each report of the merge carries its own franchisee's letterhead, if it has one.
                const franchiseLetterhead = checkBox
                    ? null
                    : await resolveFranchiseLetterheadOverride({
                        tenantId: reportTenantId,
                        bookingId: reportBookingId,
                        reportId,
                    });

                if (labPdfFormat === "reportFormat5") {
                    const ensured = await ensureFormat5Snapshot({
                        htmlContent: gettingcustomization?.htmlContent || "",
                        header: gettingcustomization?.header || "",
                        footer: gettingcustomization?.footer || "",
                        reportId,
                        bookingId: reportBookingId,
                        tenantId: reportTenantId,
                        origin: requestOrigin,
                    });
                    const backgroundImageUrl = checkBox
                        ? ""
                        : (franchiseLetterhead?.url || await resolveLetterheadBackgroundImage({
                            tenantId: reportTenantId,
                            backgroundImageUrl: "",
                            customizationBackgroundImageUrl: gettingcustomization?.backgroundImageUrl,
                        }));
                    const nablLogoUrl = await resolveNablLogoForReport({
                        tenantId: reportTenantId,
                        bookingId: reportBookingId,
                        reportId,
                        user: labNablUser,
                    });

                    const format5Buffer = await generateReportFormat5PdfBuffer(
                        {
                            pdfformat: labPdfFormat,
                            tenantId: reportTenantId,
                            bookingId: reportBookingId,
                            reportId,
                            layerone: isLayerOneTenant,
                            htmlContent: sanitizePdfHtmlContent(
                                normalizeSectionPageBreaks(ensured.htmlContent, Boolean(reportDoc?.categorizedPDF))
                            ),
                            header: ensured.header,
                            footer: ensured.rebuilt ? ensured.footer : (gettingcustomization?.footer || ""),
                            backgroundImageUrl,
                            checkBox: Boolean(checkBox),
                            showlab: gettingcustomization?.showlab ?? false,
                            showdoctorfirst: gettingcustomization?.showdoctorfirst ?? true,
                            showdoctorsecond: gettingcustomization?.showdoctorsecond ?? true,
                            fileInputLab: gettingcustomization?.fileInputLab || "",
                            fileInputDoctorleft: gettingcustomization?.fileInputDoctorleft || "",
                            fileInputDoctorright: gettingcustomization?.fileInputDoctorright || "",
                            fileInputLabtext: gettingcustomization?.fileInputLabtext || "",
                            fileInputDoctorlefttext: gettingcustomization?.fileInputDoctorlefttext || "",
                            fileInputDoctorrighttext: gettingcustomization?.fileInputDoctorrighttext || "",
                            ...resolveFormat5RenderSettings({
                                defaultSettings: tenantDefaultSettings,
                                customizationDoc: gettingcustomization,
                            }),
                            ...(franchiseLetterhead?.layout || {}),
                            nablLogoUrl,
                            nablSettings: buildNablSettings({}, tenantDefaultSettings),
                            user: labNablUser,
                            origin: requestOrigin,
                        },
                        getFormat5PdfDeps()
                    );

                    const format5Pdf = await PDFDocument.load(format5Buffer);
                    const format5Pages = await mergedPdf.copyPages(format5Pdf, format5Pdf.getPageIndices());
                    format5Pages.forEach((page) => mergedPdf.addPage(page));
                    continue;
                }

                // Prepare merged values
                const mergedValues = {
                    tenantId: reportTenantId,
                    bookingId: reportBookingId,
                    showInvest: tenantDefaultSettings?.showInvest ?? gettingcustomization?.showInvest ?? true,
                    BoldRow: tenantDefaultSettings?.BoldRow ?? gettingcustomization?.BoldRow ?? true,
                    HLinred: tenantDefaultSettings?.HLinred ?? gettingcustomization?.HLinred ?? false,
                    HighLow: tenantDefaultSettings?.HighLow ?? gettingcustomization?.HighLow ?? false,
                    RowSpacing: tenantDefaultSettings?.RowSpacing ?? gettingcustomization?.RowSpacing ?? 3,
                    selectedFontSize: tenantDefaultSettings?.selectedFontSize ?? gettingcustomization?.selectedFontSize ?? 10,
                    reportId: reportId,
                    htmlContent: gettingcustomization?.htmlContent || "",
                    cssContent: gettingcustomization?.cssContent || "",
                    header: gettingcustomization?.header || "",
                    footer: gettingcustomization?.footer || "",
                    backgroundImageUrl: checkBox ? "" : (gettingcustomization?.backgroundImageUrl || ""),
                    headermargin: tenantDefaultSettings?.headermargin ?? gettingcustomization?.headermargin ?? "2.8",
                    footermargin: tenantDefaultSettings?.footermargin ?? gettingcustomization?.footermargin ?? "1",
                    marginRight: tenantDefaultSettings?.marginRight ?? gettingcustomization?.marginRight ?? "0",
                    marginLeft: tenantDefaultSettings?.marginLeft ?? gettingcustomization?.marginLeft ?? "0",
                    investigationmargin: tenantDefaultSettings?.investigationmargin ?? gettingcustomization?.investigationmargin ?? 40,
                    showlab: gettingcustomization?.showlab ?? false,
                    showdoctorfirst: gettingcustomization?.showdoctorfirst ?? true,
                    showdoctorsecond: gettingcustomization?.showdoctorsecond ?? true,
                    fileInputLab: gettingcustomization?.fileInputLab || "",
                    fileInputDoctorleft: gettingcustomization?.fileInputDoctorleft || "",
                    fileInputDoctorright: gettingcustomization?.fileInputDoctorright || "",
                    fileInputLabtext: gettingcustomization?.fileInputLabtext || "",
                    fileInputDoctorlefttext: gettingcustomization?.fileInputDoctorlefttext || "",
                    fileInputDoctorrighttext: gettingcustomization?.fileInputDoctorrighttext || "",
                    showCategory: parseBooleanSetting(tenantDefaultSettings?.showCategory ?? gettingcustomization?.showCategory, true),
                    showTestHeading: parseBooleanSetting(tenantDefaultSettings?.showTestHeading ?? gettingcustomization?.showTestHeading, true),
                };

                applyFranchiseLetterheadToValues(mergedValues, franchiseLetterhead);

                mergedValues.nablLogoUrl = await resolveNablLogoForReport({
                    tenantId: reportTenantId,
                    bookingId: reportBookingId,
                    reportId: reportId,
                    user: req.user
                });

                // Generate individual PDF buffer
                const pdfBuffer = await generateSinglePdfBuffer(mergedValues, req.user, labPdfFormat);

                // Load the PDF
                const pdf = await PDFDocument.load(pdfBuffer);

                // Copy all pages from this PDF to the merged PDF
                const copiedPages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
                copiedPages.forEach((page) => {
                    mergedPdf.addPage(page);
                });

            } catch (error) {
                console.error(`Error processing report ${reportId}:`, error);
                // Continue with other reports even if one fails
            }
        }

        // Save the merged PDF
        const mergedPdfBytes = await mergedPdf.save();

        // Send the merged PDF as response
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="merged_reports.pdf"');
        res.setHeader('Content-Length', mergedPdfBytes.length);
        res.end(Buffer.from(mergedPdfBytes));

        // Audit trail: downloading a merged PDF counts as a download for every
        // report (booking) that was part of the merge.
        try {
            const tenantId = req.user?.tenantId?._id;
            const validReportIds = (reportIds || []).filter((id) => mongoose.Types.ObjectId.isValid(id));
            if (tenantId && validReportIds.length > 0) {
                const mergedReports = await reports
                    .find({ _id: { $in: validReportIds }, tenantId }, { bookingId: 1 })
                    .lean();
                await recordReportPrintAuditForMany({
                    tenantId,
                    bookingIds: mergedReports.map((report) => report.bookingId),
                    reportIds: mergedReports.map((report) => report._id),
                    user: req.user,
                    action: 'DOWNLOAD'
                });
            }
        } catch (auditError) {
            console.error('[print-audit] merge audit failed:', auditError?.message || auditError);
        }

    } catch (error) {
        console.error('Error merging PDFs:', error);
        res.status(500).json({
            message: 'Error merging PDFs',
            error: error.message
        });
    }
};

// Helper function to generate single PDF buffer
async function generateSinglePdfBuffer(mergedValues, user, resolvedPdfFormat = "") {

    // The lab's format, same as a single download (see resolveLabPdfFormat)
    const pdfformat = resolvedPdfFormat || await resolveLabPdfFormat(user, mergedValues?.tenantId);

    if (pdfformat === "reportFormat5") {
        return await generateReportFormat5PdfBuffer(
            {
                ...mergedValues,
                pdfformat,
                layerone: user?.tenantId?.modelType === "1layer",
                user,
            },
            getFormat5PdfDeps()
        );
    }

    const format3 = pdfformat === "reportFormat3" ? true : false;
    const layerone = user?.tenantId?.modelType === "1layer";

    if (layerone) {
        mergedValues.showInvest = false;
    }

    const cmToPx = (cm) => cm * 37.795;

    const headermarginPx = cmToPx(finitePdfNumber(mergedValues.headermargin, 2.8, { max: 10 }));
    const footermarginPx = cmToPx(finitePdfNumber(mergedValues.footermargin, 1, { max: 10 }));
    const marginRightPx = cmToPx(finitePdfNumber(mergedValues.marginRight, 0, { max: 10 }));
    const marginLeftPx = cmToPx(finitePdfNumber(mergedValues.marginLeft, 0, { max: 10 }));

    /* Clamp investigationmargin to A4-valid desktop range before computing
       Puppeteer margin.top — prevents mobile-inflated DB values from
       collapsing or inverting the header/content gap. */
    mergedValues.investigationmargin = finitePdfNumber(mergedValues.investigationmargin, 135, { min: 60, max: 280 });
    // Safe gap range: min 0.1 cm (strict restriction against 0 or negative overlap), max 10 cm, default 1 cm
    const headerContentGapCmMerge = finitePdfNumber(mergedValues.headerContentGap, 1, { min: 0.1, max: 10 });

    mergedValues.htmlContent = sanitizePdfHtmlContent(mergedValues.htmlContent);
    const inlinedSegments = await inlinePdfHtmlSegments({
        htmlContent: mergedValues.htmlContent,
        header: mergedValues.header,
        footer: mergedValues.footer
    });

    const pdfBuffer = await withQueuedPdfPage(`merge-report-pdf:${mergedValues.reportId}`, async (page) => {
        const contentWithCssAndImage = `
        <html>
            <head>
                <style>
                    @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
                    *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
                        font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
                        -webkit-font-smoothing: antialiased;
                        -moz-osx-font-smoothing: grayscale;
                        text-rendering: optimizeLegibility;
                    }
                    *{
                        margin: 0px;
                        padding: 0px;
                        box-sizing: border-box;
                    }
                    ${mergedValues.cssContent}
                    #measure-header-box-merge {
                        position: absolute;
                        left: -9999px;
                        top: 0;
                        width: 100%;
                        visibility: hidden;
                        pointer-events: none;
                    }
                    #measure-header-box-merge .pdf-header-div {
                        width: ${format3 ? "100%" : "95%"}; 
                        margin: 0 auto;
                        border: ${format3 ? "none" : "1px solid black"};
                    }
                    #measure-header-box-merge .report-details {
                        margin: 0 !important;
                        padding: 0 !important;
                    }
                    #measure-header-box-merge .report-details-innerDiv2 {
                        width: ${format3 ? "95%" : "100%"} !important;
                        font-size: 12px;
                        border: none !important;
                    }
                    #measure-header-box-merge #investDiv {
                        display: ${mergedValues.showInvest ? 'flex' : 'none'};
                    }
                    #measure-header-box-merge .time-div {
                        width: 40% !important;
                    }
                    html, body {
                        margin: 0 !important;
                        padding: 0 !important;
                    }
                    .middle, .container2, .table-div, table, .section, .headings {
                        margin-top: 0 !important;
                        padding-top: 0 !important;
                    }
                    .headings h1, .headings h2, .headings h3, .headings h4, .headings h5, .headings h6, .headings p,
                    h1, h2, h3, h4, h5, h6 {
                        margin-top: 0 !important;
                    }
                    tr.page-break {
                        page-break-before: always !important;
                        break-before: page !important;
                        display: table-row !important;
                    }
                    div.page-break, .section.page-break, .section.row-page-break {
                        page-break-before: always !important;
                        break-before: page !important;
                        display: block !important;
                    }
                    .test-table > tbody > tr:not(:has(.details-row)):not(:has(.documented-content)) {
                        page-break-inside: avoid !important;
                        break-inside: avoid !important;
                    }
                    .details-row, .interpretation, .documented-content, .moreDetails {
                        page-break-inside: auto !important;
                        break-inside: auto !important;
                    }
                    .details-row tr, .documented-content tr {
                        page-break-inside: avoid !important;
                        break-inside: avoid !important;
                    }
                    .details-row p, .documented-content p, .details-row li, .documented-content li {
                        page-break-inside: avoid;
                        break-inside: avoid;
                    }
                    .headings {
                        width: 100% !important;
                        text-align: center !important;
                        margin: 6px auto !important;
                    }
                    .headings h1, .headings h2, .headings h3, .headings h4, .headings h5, .headings h6,
                    .section-heading-main, .section-heading-sub, .test-heading, .category-heading {
                        text-align: center !important;
                        margin: 0 auto !important;
                        display: block !important;
                        width: 100% !important;
                    }
                    .wrong i, .delete-btn i {
                        display: none;
                    }
                    ${(mergedValues.showCategory === false || mergedValues.showCategory === 'false') ? `
                    .headings h2, .section-heading-main, .category-heading {
                        display: none !important;
                    }
                    ` : ''}
                    ${(mergedValues.showTestHeading === false || mergedValues.showTestHeading === 'false') ? `
                    .headings h3, .headings h4, .section-heading-sub, .test-heading {
                        display: none !important;
                    }
                    ` : ''}
                    ${((mergedValues.showCategory === false || mergedValues.showCategory === 'false') && (mergedValues.showTestHeading === false || mergedValues.showTestHeading === 'false')) ? `
                    .headings {
                        display: none !important;
                        margin: 0 !important;
                        padding: 0 !important;
                    }
                    .section-heading-row, .section-heading-cell, .section-heading-wrap {
                        display: none !important;
                    }
                    ` : ''}
                    tr, th, td, table td, table th, .high-low, .unit, .reference,
                    .details-row, .details-row *,
                    .documented-content, .documented-content *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6),
                    .interpretation, .interpretation *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6),
                    .moreDetails, .moreDetails *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6) {
                        font-size: ${mergedValues.selectedFontSize}px !important;
                        line-height: 1.35 !important;
                    }
                    .test-name, .test-name * {
                        font-size: ${Number(mergedValues.selectedFontSize) + 4}px !important;
                    }
                    .multi-test-name {
                        font-weight: 700 !important;
                        text-decoration: underline !important;
                        display: inline-block !important;
                    }
                    .multi-test-row td.test-name {
                        padding-left: 0 !important;
                        text-indent: 0 !important;
                    }
                    .parameter-row td.test-name,
                    .parameter-name,
                    td.parameter-name {
                        padding-left: 20px !important;
                    }
                    .documented-content h1, .interpretation h1 { font-size: ${Number(mergedValues.selectedFontSize) + 4}px !important; font-weight: bold !important; margin: 6px 0 !important; }
                    .documented-content h2, .interpretation h2 { font-size: ${Number(mergedValues.selectedFontSize) + 3}px !important; font-weight: bold !important; margin: 5px 0 !important; }
                    .documented-content h3, .interpretation h3 { font-size: ${Number(mergedValues.selectedFontSize) + 2}px !important; font-weight: bold !important; margin: 4px 0 !important; }
                    .documented-content h4, .interpretation h4 { font-size: ${Number(mergedValues.selectedFontSize) + 1}px !important; font-weight: bold !important; margin: 3px 0 !important; }
                    .documented-content, .interpretation, .moreDetails {
                        overflow-x: hidden !important;
                        word-wrap: break-word !important;
                        overflow-wrap: break-word !important;
                    }
                    .documented-content table, .interpretation table {
                        border-collapse: collapse !important;
                        width: 100% !important;
                        max-width: 100% !important;
                        table-layout: auto !important;
                        margin: 4px 0 !important;
                    }
                    .documented-content table td, .documented-content table th,
                    .interpretation table td, .interpretation table th {
                        border: 1px solid #d0d0d0 !important;
                        padding: 3px 5px !important;
                        word-break: break-word !important;
                    }
                    .documented-content figure.table, .interpretation figure.table {
                        width: 100% !important;
                        max-width: 100% !important;
                        margin: 4px 0 !important;
                        display: block !important;
                    }
                    .documented-content img, .interpretation img, .moreDetails img {
                        max-width: 100% !important;
                        height: auto !important;
                        display: block !important;
                        margin: 4px auto !important;
                    }
                    td {
                        padding-top: ${parseFloat(mergedValues.RowSpacing) / 2}px !important;
                        padding-bottom: ${parseFloat(mergedValues.RowSpacing) / 2}px !important;
                    }
                    td .HL span {
                        display: ${mergedValues.HighLow ? 'block' : 'none'};
                    }
                    .high-low .HL span {
                        color: ${mergedValues.HLinred ? 'red' : 'black'} !important;
                    }
                    .BoldRow td.high-low, .BoldRow td.high-low .cell-edit {
                        color: ${mergedValues.HLinred ? '#9b111e' : 'inherit'} !important;
                    }
                    .BoldRow {
                        font-weight: ${mergedValues.BoldRow ? 'bold' : '400'} !important; 
                    }
                    .deletion {
                        display: none !important;
                    }
                    td.wrong {
                        display: none !important;
                    }
                    .methods {
                        font-size: ${Math.max(8, mergedValues.selectedFontSize - 3)}px !important;
                        color: #565656 !important;
                        margin-top: 2px !important;
                    }
                </style>
            </head>
            <body>
                <div id="measure-header-box-merge">
                    <div class="pdf-header-div">
                        ${inlinedSegments.header}
                    </div>
                </div>
                <div class="middle">
                ${inlinedSegments.htmlContent}
                </div>
            </body>
        </html>`;

        await page.setContent(contentWithCssAndImage, { waitUntil: 'domcontentloaded', timeout: pdfContentLoadTimeout });
        await waitForPdfDocumentReady(page);

        // Measure actual rendered header height in the A4 viewport
        const measuredHeaderHeightPx = await page.evaluate(() => {
            const el = document.querySelector('#measure-header-box-merge .pdf-header-div');
            if (!el) return 0;
            return Math.ceil(el.getBoundingClientRect().height || el.offsetHeight || 0);
        });
        const effectiveHeaderHeight = measuredHeaderHeightPx > 0
            ? measuredHeaderHeightPx
            : finitePdfNumber(mergedValues.investigationmargin, 135, { min: 40, max: 500 });
        const computedMarginTopMerge = Math.ceil(headermarginPx + effectiveHeaderHeight + cmToPx(headerContentGapCmMerge));

        const renderStart = Date.now();
        const renderedPdf = await renderPdfWithFallback(page, {
            format: 'A4',
            printBackground: true,
            displayHeaderFooter: true,
            headerTemplate: `
            <html>
                <head>
                    <style>
                        @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
                        *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
                            font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
                            -webkit-font-smoothing: antialiased;
                            -moz-osx-font-smoothing: grayscale;
                            text-rendering: optimizeLegibility;
                        }
                        *{
                            margin: 0px;
                            padding: 0px;
                            box-sizing: border-box;
                        }
                        .pdf-header-div {
                            width: ${format3 ? "100%" : "95%"}; 
                            margin: 0 auto;
                            border: ${format3 ? "none" : "1px solid black"};
                            margin-top: ${format3 ? "0" : mergedValues.headermargin}cm !important;
                        }
                        .report-details {
                            margin: 0 !important;
                            padding: 0 !important;
                        }
                        .report-details-innerDiv2 {
                            width: ${format3 ? "95%" : "100%"} !important;
                            font-size: 12px;
                            margin-top: ${format3 ? mergedValues.headermargin : "0"}cm !important;
                            border: none !important;
                        }
                        #investDiv {
                            display: ${mergedValues.showInvest ? 'flex' : 'none'}
                            }
                        .time-div {
                            width: 40% !important;
                        }
                        .infor-div {
                            padding-top: 1px !important;
                            padding-bottom: 1px !important;
                        }
                        .registered-div2 {
                            padding-top: 1px !important;
                            padding-bottom: 1px !important;
                        }
                    </style>
                </head>
                <body>
                    <div class="pdf-header-div"> 
                    ${inlinedSegments.header}
                </div>
                </body>
            </html>`,
            footerTemplate: `
            <html>
                <head>
                    <style>
                        @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
                        *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
                            font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
                            -webkit-font-smoothing: antialiased;
                            -moz-osx-font-smoothing: grayscale;
                            text-rendering: optimizeLegibility;
                        }
                        *{
                            margin: 0px;
                            padding: 0px;
                            box-sizing: border-box;
                        }
                        ${mergedValues.cssContent}
                        .pdf-footer-div {
                            width: 92%; 
                            display: flex;
                            justify-content: center;
                            font-size: 12px; 
                            font-weight: 450; 
                            text-align: center; 
                            margin: 0px auto;
                            margin-bottom: ${footermarginPx}px;
                        }
                    </style>
                </head>
                <body>
            <div class="pdf-footer-div">
                ${inlinedSegments.footer}
            </div>
                </body>
            </html>`,
            margin: {
                top: `${computedMarginTopMerge}px`,
                bottom: '175px',
                left: `${marginLeftPx > 0 ? marginLeftPx : 10}px`,
                right: `${marginRightPx > 0 ? marginRightPx : 10}px`
            },
        });
        updatePdfMetrics({ lastRenderMs: Date.now() - renderStart, lastPdfSizeBytes: renderedPdf.length });
        return renderedPdf;
    });

    // Add background if needed
    const pdfWithBackground = (await addBackgroundToPdf(pdfBuffer, mergedValues.backgroundImageUrl)) || pdfBuffer;
    const nablLogoToApply = mergedValues.nablLogoUrl || (await resolveNablLogoForReport({
        tenantId: mergedValues.tenantId,
        bookingId: mergedValues.bookingId,
        reportId: mergedValues.reportId,
        user
    }));
    const finalPdfBuffer = (await applyNablLogoToPdf(pdfWithBackground, nablLogoToApply, mergedValues?.nablSettings)) || pdfWithBackground;

    // Adjust margins
    const finalpdfbufferwithmargin = await adjustPdfMargins(finalPdfBuffer, 0, 0);
    const attachmentAwarePdfBuffer = await mergePdfWithBookingAttachments({
        pdfBuffer: finalpdfbufferwithmargin,
        tenantId: mergedValues.tenantId,
        bookingId: mergedValues.bookingId,
        reportId: mergedValues.reportId,
    });

    if (enforceSecureReportPdf) {
        return flattenPdfToSecureBuffer(attachmentAwarePdfBuffer);
    }

    return attachmentAwarePdfBuffer;
}


const getpdfcontrolleruser = async (req, res) => {

    const { value1, checkBox, htmlContent, cssContent, header, footer, backgroundImageUrl,
        headermargin, footermargin, marginRight, marginLeft, selectedFontSize, RowSpacing, HighLow,
        HLinred, BoldRow, showInvest, DownloadPdf, investigationmargin, showlab, showdoctorfirst,
        showdoctorsecond, fileInputLab, fileInputDoctorleft, fileInputDoctorright, fileInputLabtext,
        fileInputDoctorlefttext, fileInputDoctorrighttext, pdfFormat, layerOne, bookingId, tenantId,
        headerContentGap, showCategory, showTestHeading,
        selectedItems, filteredTests, filteredPanels, filteredPackages } = req.body;

    // Set only by the report QR route (reportQrDownload.controller.js), never by the request
    // body: a report opened from its QR code must carry the lab's letterhead, whatever
    // checkBox / DownloadPdf say, and is refused rather than sent without it.
    const requireLetterhead = res.locals?.requireLetterhead === true;
    const skipLetterhead = !requireLetterhead && Boolean(checkBox || DownloadPdf);

    try {
        const resolvePdfValue = (...values) => {
            for (const value of values) {
                if (value === undefined || value === null) continue;
                if (typeof value === 'string' && value.trim() === '') continue;
                return value;
            }
            return undefined;
        };

        // Attempt to fetch data from the database
        const pdfContext = await resolveUserPdfContext({ value1, bookingId, tenantId });
        const customizationTenantId = pdfContext.resolvedTenantId || tenantId || req.user?.tenantId?._id;
        const customizationQuery = { tenantId: customizationTenantId };
        if (pdfContext.resolvedBookingId) {
            customizationQuery.bookingId = pdfContext.resolvedBookingId;
        }
        let gettingcustomization = await customization.findOne(customizationQuery).sort({ updatedAt: -1 }).lean();
        if (!gettingcustomization && pdfContext.resolvedReportId && mongoose.Types.ObjectId.isValid(pdfContext.resolvedReportId)) {
            gettingcustomization = await customization.findOne({
                tenantId: customizationTenantId,
                reportId: pdfContext.resolvedReportId
            }).sort({ updatedAt: -1 }).lean();
        }
        if (pdfContext.resolvedReportId && mongoose.Types.ObjectId.isValid(pdfContext.resolvedReportId)) {
            const reportCustomization = await customization.findOne({
                tenantId: customizationTenantId,
                reportId: pdfContext.resolvedReportId
            }).sort({ updatedAt: -1 }).lean();
            if (hasPdfMarkup(reportCustomization?.htmlContent)) {
                gettingcustomization = reportCustomization;
            }
        }
        // Signed-in callers get the lab's format (see resolveLabPdfFormat); the public QR page
        // sends the lab's format itself, and the tenant admin is the fallback below.
        const userPdfFormat = req.user ? await resolveLabPdfFormat(req.user, customizationTenantId) : undefined;
        const userLayerOne = req.user?.tenantId?.modelType === "1layer";
        const letterheadTenantId = pdfContext.resolvedTenantId || tenantId || req.user?.tenantId?._id;
        // A franchisee's report carries the letterhead the lab assigned to that franchisee.
        const franchiseLetterhead = skipLetterhead
            ? null
            : await resolveFranchiseLetterheadOverride({
                tenantId: letterheadTenantId,
                bookingId: pdfContext.resolvedBookingId || bookingId,
                reportId: pdfContext.resolvedReportId,
            });
        let resolvedBackgroundImageUrl;
        if (franchiseLetterhead) {
            // QR download: the franchise letterhead or nothing. The lab's letterheads are not a
            // fallback here, so a franchisee's patient never gets the report on the wrong brand;
            // the scanner sees "try again" instead.
            if (requireLetterhead) {
                const usable = await loadLetterheadImage(franchiseLetterhead.url, { origin: resolveRequestOrigin(req) });
                if (!usable) {
                    throw new Error(`Letterhead required, but the franchise letterhead of franchisee ${franchiseLetterhead.franchiseeId} could not be loaded`);
                }
            }
            resolvedBackgroundImageUrl = franchiseLetterhead.url;
        } else if (requireLetterhead) {
            // The image saved with the report first; if it was deleted, replaced or is a
            // format pdf-lib cannot embed, the lab's other letterheads are tried in turn.
            const letterhead = await resolveUsableLetterhead({
                tenantId: letterheadTenantId,
                preferred: [backgroundImageUrl, gettingcustomization?.backgroundImageUrl],
                origin: resolveRequestOrigin(req),
            });
            if (!letterhead.url && letterhead.candidates.length) {
                throw new Error(`Letterhead required, but none of the lab's ${letterhead.candidates.length} letterhead image(s) could be loaded`);
            }
            if (!letterhead.url) {
                console.warn(`[Report QR] Lab ${letterheadTenantId} has no letterhead uploaded; report ${pdfContext.resolvedReportId} is sent without one.`);
            }
            resolvedBackgroundImageUrl = letterhead.url;
        } else {
            resolvedBackgroundImageUrl = await resolveLetterheadBackgroundImage({
                tenantId: letterheadTenantId,
                backgroundImageUrl,
                customizationBackgroundImageUrl: gettingcustomization?.backgroundImageUrl,
            });
        }
        const defaultsetting = await defaultpdfsetting.findOne({ tenantId: pdfContext.resolvedTenantId || tenantId || req.user?.tenantId?._id }).lean();
        const resolvedUserNablLogoUrl = await resolveNablLogoForReport({
            tenantId: pdfContext.resolvedTenantId || tenantId,
            bookingId: pdfContext.resolvedBookingId || bookingId,
            reportId: pdfContext.resolvedReportId,
            user: req.user
        });
        let mergedValues;

        let resolvedHtmlContent = resolvePdfValue(htmlContent, gettingcustomization?.htmlContent, defaultsetting?.htmlContent, "") || "";
        let resolvedHeader = resolvePdfValue(header, gettingcustomization?.header, defaultsetting?.header, "") || "";

        const isSelectiveRequest = Boolean(
            (Array.isArray(selectedItems) && selectedItems.length > 0) ||
            (Array.isArray(filteredTests) && filteredTests.length > 0) ||
            (Array.isArray(filteredPanels) && filteredPanels.length > 0) ||
            (Array.isArray(filteredPackages) && filteredPackages.length > 0)
        );

        let reportDoc = null;
        if (!hasPdfMarkup(resolvedHtmlContent) || !resolvedHtmlContent.includes('<table') || !hasPdfMarkup(resolvedHeader)) {
            reportDoc = await reports.findOne(
                pdfContext.resolvedReportId && mongoose.Types.ObjectId.isValid(pdfContext.resolvedReportId)
                    ? { _id: pdfContext.resolvedReportId }
                    : { bookingId: pdfContext.resolvedBookingId || bookingId }
            ).lean();
        }

        // Fallback reconstruction if htmlContent is empty or lacks table structure
        if ((!hasPdfMarkup(resolvedHtmlContent) || !resolvedHtmlContent.includes('<table')) && reportDoc?.CategoryAndTest?.length > 0) {
            resolvedHtmlContent = buildHtmlFromReport(reportDoc);
        }

        // Fallback reconstruction if header is empty
        if (!hasPdfMarkup(resolvedHeader) && reportDoc) {
            resolvedHeader = buildHeaderFromReport(reportDoc);
        }

        if (isSelectiveRequest) {
            const filteredResult = filterHtmlContentBySelection({
                htmlContent: resolvedHtmlContent,
                header: resolvedHeader,
                selectedItems,
                filteredTests,
                filteredPanels,
                filteredPackages,
                categorizedPDF: pdfContext.categorizedPDF
            });
            resolvedHtmlContent = filteredResult.htmlContent;
            resolvedHeader = filteredResult.header;
        } else if (resolvedHtmlContent) {
            // Apply page breaks according to categorizedPDF for full reports
            try {
                resolvedHtmlContent = sanitizePdfHtmlContent(resolvedHtmlContent);
                const $norm = cheerio.load(resolvedHtmlContent, null, false);
                const allSecs = $norm('.section').filter((_, el) => isTopLevelPdfSection($norm(el)));
                if (allSecs.length > 0) {
                    allSecs.each((idx, secEl) => {
                        const $s = $norm(secEl);
                        if (pdfContext.categorizedPDF) {
                            if (idx === 0) $s.removeClass('page-break');
                            else $s.addClass('page-break');
                        } else {
                            $s.removeClass('page-break');
                        }
                    });
                    resolvedHtmlContent = $norm.html();
                }
            } catch (normErr) {
                console.warn('Could not normalize page breaks in getpdfcontrolleruser:', normErr);
            }
        }

        resolvedHtmlContent = sanitizePdfHtmlContent(resolvedHtmlContent);

        if (skipLetterhead) {
            mergedValues = {
                pdfformat: resolvePdfValue(pdfFormat, userPdfFormat, gettingcustomization?.format, defaultsetting?.format, "") || "",
                layerone: resolvePdfValue(layerOne, userLayerOne ? "1layer" : "", gettingcustomization?.layerone, defaultsetting?.layerone, "") || "",
                tenantId: resolvePdfValue(pdfContext.resolvedTenantId, gettingcustomization?.tenantId, defaultsetting?.tenantId, "") || "",
                bookingId: resolvePdfValue(pdfContext.resolvedBookingId, gettingcustomization?.bookingId, defaultsetting?.bookingId, "") || "",
                showInvest: resolvePdfValue(showInvest, gettingcustomization?.showInvest, defaultsetting?.showInvest, false),
                BoldRow: resolvePdfValue(BoldRow, gettingcustomization?.BoldRow, defaultsetting?.BoldRow, false),
                HLinred: resolvePdfValue(HLinred, gettingcustomization?.HLinred, defaultsetting?.HLinred, false),
                HighLow: resolvePdfValue(HighLow, gettingcustomization?.HighLow, defaultsetting?.HighLow, false),
                RowSpacing: resolvePdfValue(defaultsetting?.RowSpacing, RowSpacing, gettingcustomization?.RowSpacing, 3),
                selectedFontSize: resolvePdfValue(defaultsetting?.selectedFontSize, selectedFontSize, gettingcustomization?.selectedFontSize, 10),
                reportId: pdfContext.resolvedReportId,
                htmlContent: resolvedHtmlContent,
                cssContent: resolvePdfValue(cssContent, gettingcustomization?.cssContent, defaultsetting?.cssContent, "") || "",
                header: resolvedHeader,
                footer: resolvePdfValue(footer, gettingcustomization?.footer, defaultsetting?.footer, "") || "",
                backgroundImageUrl: "",
                headermargin: resolvePdfValue(headermargin, gettingcustomization?.headermargin, defaultsetting?.headermargin, "2.8") || "2.8",
                footermargin: resolvePdfValue(footermargin, gettingcustomization?.footermargin, defaultsetting?.footermargin, "1") || "1",
                marginRight: resolvePdfValue(marginRight, gettingcustomization?.marginRight, defaultsetting?.marginRight, "0") || "0",
                marginLeft: resolvePdfValue(marginLeft, gettingcustomization?.marginLeft, defaultsetting?.marginLeft, "0") || "0",
                investigationmargin: resolvePdfValue(investigationmargin, gettingcustomization?.investigationmargin, defaultsetting?.investigationmargin, 40),
                showlab: resolvePdfValue(showlab, gettingcustomization?.showlab, defaultsetting?.showlab, false),
                showdoctorfirst: resolvePdfValue(showdoctorfirst, gettingcustomization?.showdoctorfirst, defaultsetting?.showdoctorfirst, true),
                showdoctorsecond: resolvePdfValue(showdoctorsecond, gettingcustomization?.showdoctorsecond, defaultsetting?.showdoctorsecond, true),
                fileInputLab: resolvePdfValue(fileInputLab, gettingcustomization?.fileInputLab, defaultsetting?.fileInputLab, "") || "",
                fileInputDoctorleft: resolvePdfValue(fileInputDoctorleft, gettingcustomization?.fileInputDoctorleft, defaultsetting?.fileInputDoctorleft, "") || "",
                fileInputDoctorright: resolvePdfValue(fileInputDoctorright, gettingcustomization?.fileInputDoctorright, defaultsetting?.fileInputDoctorright, "") || "",
                fileInputLabtext: resolvePdfValue(fileInputLabtext, gettingcustomization?.fileInputLabtext, defaultsetting?.fileInputLabtext, "") || "",
                fileInputDoctorlefttext: resolvePdfValue(fileInputDoctorlefttext, gettingcustomization?.fileInputDoctorlefttext, defaultsetting?.fileInputDoctorlefttext, "") || "",
                fileInputDoctorrighttext: resolvePdfValue(fileInputDoctorrighttext, gettingcustomization?.fileInputDoctorrighttext, defaultsetting?.fileInputDoctorrighttext, "") || "",
                headerContentGap: resolvePdfValue(headerContentGap, gettingcustomization?.headerContentGap, defaultsetting?.headerContentGap, 1) ?? 1,
                showCategory: parseBooleanSetting(resolvePdfValue(showCategory, gettingcustomization?.showCategory, defaultsetting?.showCategory, true), true),
                showTestHeading: parseBooleanSetting(resolvePdfValue(showTestHeading, gettingcustomization?.showTestHeading, defaultsetting?.showTestHeading, true), true),
                DownloadPdf: Boolean(DownloadPdf),
                isSelectiveRequest,
                res
            };
        } else {
            mergedValues = {
                pdfformat: resolvePdfValue(pdfFormat, userPdfFormat, gettingcustomization?.format, defaultsetting?.format, "") || "",
                layerone: resolvePdfValue(layerOne, userLayerOne ? "1layer" : "", gettingcustomization?.layerone, defaultsetting?.layerone, "") || "",
                tenantId: resolvePdfValue(pdfContext.resolvedTenantId, gettingcustomization?.tenantId, defaultsetting?.tenantId, "") || "",
                bookingId: resolvePdfValue(pdfContext.resolvedBookingId, gettingcustomization?.bookingId, defaultsetting?.bookingId, "") || "",
                showInvest: resolvePdfValue(showInvest, gettingcustomization?.showInvest, defaultsetting?.showInvest, false),
                BoldRow: resolvePdfValue(BoldRow, gettingcustomization?.BoldRow, defaultsetting?.BoldRow, false),
                HLinred: resolvePdfValue(HLinred, gettingcustomization?.HLinred, defaultsetting?.HLinred, false),
                HighLow: resolvePdfValue(HighLow, gettingcustomization?.HighLow, defaultsetting?.HighLow, false),
                RowSpacing: resolvePdfValue(defaultsetting?.RowSpacing, RowSpacing, gettingcustomization?.RowSpacing, 3),
                selectedFontSize: resolvePdfValue(defaultsetting?.selectedFontSize, selectedFontSize, gettingcustomization?.selectedFontSize, 10),
                reportId: pdfContext.resolvedReportId,
                htmlContent: resolvedHtmlContent,
                cssContent: resolvePdfValue(cssContent, gettingcustomization?.cssContent, defaultsetting?.cssContent, "") || "",
                header: resolvedHeader,
                footer: resolvePdfValue(footer, gettingcustomization?.footer, defaultsetting?.footer, "") || "",
                backgroundImageUrl: resolvedBackgroundImageUrl,
                headermargin: resolvePdfValue(headermargin, gettingcustomization?.headermargin, defaultsetting?.headermargin, "2.8") || "2.8",
                footermargin: resolvePdfValue(footermargin, gettingcustomization?.footermargin, defaultsetting?.footermargin, "1") || "1",
                marginRight: resolvePdfValue(marginRight, gettingcustomization?.marginRight, defaultsetting?.marginRight, "0") || "0",
                marginLeft: resolvePdfValue(marginLeft, gettingcustomization?.marginLeft, defaultsetting?.marginLeft, "0") || "0",
                investigationmargin: resolvePdfValue(investigationmargin, gettingcustomization?.investigationmargin, defaultsetting?.investigationmargin, 40),
                showlab: resolvePdfValue(showlab, gettingcustomization?.showlab, defaultsetting?.showlab, false),
                showdoctorfirst: resolvePdfValue(showdoctorfirst, gettingcustomization?.showdoctorfirst, defaultsetting?.showdoctorfirst, true),
                showdoctorsecond: resolvePdfValue(showdoctorsecond, gettingcustomization?.showdoctorsecond, defaultsetting?.showdoctorsecond, true),
                fileInputLab: resolvePdfValue(fileInputLab, gettingcustomization?.fileInputLab, defaultsetting?.fileInputLab, "") || "",
                fileInputDoctorleft: resolvePdfValue(fileInputDoctorleft, gettingcustomization?.fileInputDoctorleft, defaultsetting?.fileInputDoctorleft, "") || "",
                fileInputDoctorright: resolvePdfValue(fileInputDoctorright, gettingcustomization?.fileInputDoctorright, defaultsetting?.fileInputDoctorright, "") || "",
                fileInputLabtext: resolvePdfValue(fileInputLabtext, gettingcustomization?.fileInputLabtext, defaultsetting?.fileInputLabtext, "") || "",
                fileInputDoctorlefttext: resolvePdfValue(fileInputDoctorlefttext, gettingcustomization?.fileInputDoctorlefttext, defaultsetting?.fileInputDoctorlefttext, "") || "",
                fileInputDoctorrighttext: resolvePdfValue(fileInputDoctorrighttext, gettingcustomization?.fileInputDoctorrighttext, defaultsetting?.fileInputDoctorrighttext, "") || "",
                headerContentGap: resolvePdfValue(headerContentGap, gettingcustomization?.headerContentGap, defaultsetting?.headerContentGap, 1) ?? 1,
                showCategory: parseBooleanSetting(resolvePdfValue(showCategory, gettingcustomization?.showCategory, defaultsetting?.showCategory, true), true),
                showTestHeading: parseBooleanSetting(resolvePdfValue(showTestHeading, gettingcustomization?.showTestHeading, defaultsetting?.showTestHeading, true), true),
                DownloadPdf: Boolean(DownloadPdf),
                isSelectiveRequest,
                res
            };
        }

        if (!hasPdfMarkup(mergedValues.htmlContent)) {
            return res.status(400).json({
                message: "PDF content is empty. Please wait for the report to finish loading and try again."
            });
        }

        if (layerOne === "1layer" || userLayerOne) {
            mergedValues.showInvest = false;
            mergedValues.layerone = true;
        }
        mergedValues.nablLogoUrl = resolvedUserNablLogoUrl;
        mergedValues.requireLetterhead = requireLetterhead;
        applyFranchiseLetterheadToValues(mergedValues, franchiseLetterhead);

        // If QR request omitted pdfFormat, resolve the tenant admin's assigned format from DB
        if (!mergedValues.pdfformat && mergedValues.tenantId) {
            const tenantAdmin = await User.findOne({ tenantId: mergedValues.tenantId, role: "admin" })
                .select("pdfFormat")
                .lean();
            if (tenantAdmin?.pdfFormat) {
                mergedValues.pdfformat = tenantAdmin.pdfFormat;
            }
        }

        if (mergedValues.pdfformat === "reportFormat5") {
            // Same settings / NABL placement as the Format 5 page and All Reports downloads
            await generateReportFormat5Pdf(
                {
                    ...mergedValues,
                    ...resolveFormat5RenderSettings({
                        body: req.body,
                        defaultSettings: defaultsetting,
                        customizationDoc: gettingcustomization,
                    }),
                    ...(franchiseLetterhead?.layout || {}),
                    checkBox: skipLetterhead,
                    nablSettings: buildNablSettings(req.body, defaultsetting),
                    origin: resolveRequestOrigin(req),
                },
                getFormat5PdfDeps()
            );
            return;
        }

        if (mergedValues.pdfformat === "reportFormat4") {
            await pdfgeneratorcontroller3(mergedValues);
            return;
        }

        // Generate the PDF with merged values
        await pdfgeneratorcontroller2(mergedValues);

    } catch (error) {
        console.error('Error fetching PDF:', error.message);
        res.status(500).json({ message: 'Error fetching PDF', error: error.message });
    }
};

const savingPdfDatacontroller = async (req, res) => {

    const tenantId = getTenantIdFromUser(req.user);
    let userId;
    if (req.user?.role === 'staff') {
        userId = req.user.parentUser;
    } else {
        userId = req.user?._id;
    }
    const { reportId, htmlContent, cssContent, header, footer, backgroundImageUrl,
        headermargin, footermargin, investigationmargin, showlab, showdoctorfirst,
        showdoctorsecond, fileInputLab, fileInputDoctorleft, fileInputDoctorright, fileInputLabtext,
        fileInputDoctorlefttext, fileInputDoctorrighttext, bookingId, headerContentGap } = req.body;

    // console.log("header", header, "footer", footer, "htmlcontent:", htmlContent );

    // // console.log("Received data for saving PDF customization:", header);

    // Best balance of safety + simplicity
    const vars = {
        reportId, htmlContent, cssContent, header, footer, backgroundImageUrl,
        headermargin, footermargin, investigationmargin, showlab, showdoctorfirst,
        showdoctorsecond, fileInputLab, fileInputDoctorleft, fileInputDoctorright, fileInputLabtext,
        fileInputDoctorlefttext, fileInputDoctorrighttext, bookingId, headerContentGap
    };

    if (!hasPdfMarkup(htmlContent)) {
        return res.status(400).json({
            message: "Report HTML is empty. The report has not finished loading yet."
        });
    }

    const updateFields = {};
    for (const key in vars) {
        if (vars[key] != null) updateFields[key] = vars[key];
    }

    if (updateFields.headerContentGap != null) {
        updateFields.headerContentGap = finitePdfNumber(updateFields.headerContentGap, 1, { min: 0.1, max: 10 });
    }

    /* Clamp investigationmargin to A4-valid range before persisting.
       Mobile browsers measure .report-details at screen width (e.g. 375px),
       returning 300-400px — far more than the ~135px Puppeteer sees at 794px.
       Storing the inflated value would make every subsequent PDF download
       (including from desktop) produce a zero/negative body gap.
       Valid A4 header heights sit comfortably between 60px and 280px. */
    if (updateFields.investigationmargin != null) {
        const rawIM = Number(updateFields.investigationmargin);
        if (!Number.isFinite(rawIM) || rawIM < 60 || rawIM > 280) {
            updateFields.investigationmargin = 135;   // safe A4 desktop default
        }
    }

    updateFields.updatedAt = new Date();

    const customizationIdentity = [];
    if (bookingId) customizationIdentity.push({ bookingId });
    if (reportId && mongoose.Types.ObjectId.isValid(reportId)) {
        customizationIdentity.push({ reportId });
    }

    if (!customizationIdentity.length) {
        return res.status(400).json({ message: "A report or booking reference is required." });
    }

    const getcustomization = await customization.findOneAndUpdate(
        {
            tenantId: tenantId,
            $or: customizationIdentity
        },
        updateFields,
        {
            new: true,  // Return updated document
            upsert: true, // Create new record if it doesn't exist
        }
    );

    const hasDefaultSettingValues = [headermargin, footermargin, investigationmargin, headerContentGap]
        .some((value) => value !== undefined && value !== null && value !== "");

    if (hasDefaultSettingValues) {
        await saveOrUpdatePdfSetting({
            tenantId,
            createdBy: userId,
            headermargin,
            footermargin,
            investigationmargin,
            headerContentGap: updateFields.headerContentGap,
        });
    }

    return res.status(200).json(getcustomization)
}

const savePdfSettingsController = async (req, res) => {
    try {
        const tenantId = getTenantIdFromUser(req.user);
        const createdBy = req.user?.role === 'staff' ? req.user.parentUser : req.user?._id;
        const {
            selectedFontSize, RowSpacing, HighLow, HLinred, BoldRow, showInvest,
            showCategory, showTestHeading,
            headermargin, footermargin, marginRight, marginLeft, headerContentGap
        } = req.body;

        const fontSize = Number(selectedFontSize);
        const rowSpacing = Number(RowSpacing);
        const layoutValues = {
            headermargin: Number(headermargin),
            footermargin: Number(footermargin),
            marginRight: Number(marginRight),
            marginLeft: Number(marginLeft),
            headerContentGap: Number(headerContentGap ?? 1),
        };

        if (!Number.isFinite(fontSize) || fontSize < 7 || fontSize > 22 ||
            !Number.isFinite(rowSpacing) || rowSpacing < 1 || rowSpacing > 12 ||
            !Number.isFinite(layoutValues.headermargin) || layoutValues.headermargin < 0 || layoutValues.headermargin > 10 ||
            !Number.isFinite(layoutValues.footermargin) || layoutValues.footermargin < 0 || layoutValues.footermargin > 6 ||
            !Number.isFinite(layoutValues.marginRight) || layoutValues.marginRight < 0 || layoutValues.marginRight > 4 ||
            !Number.isFinite(layoutValues.marginLeft) || layoutValues.marginLeft < 0 || layoutValues.marginLeft > 4 ||
            !Number.isFinite(layoutValues.headerContentGap) || layoutValues.headerContentGap < 0.1 || layoutValues.headerContentGap > 10) {
            return res.status(400).json({ message: 'Invalid print layout, font size, or spacing value' });
        }

        const nablSettingsToSave = (
            req.body.nablLogoWidth !== undefined ||
            req.body.nablLogoHeight !== undefined ||
            req.body.nablLogoX !== undefined ||
            req.body.nablLogoY !== undefined ||
            req.body.nablLogoPosition !== undefined ||
            req.body.nablLogoPageOption !== undefined ||
            req.body.nablLogoVisible !== undefined
        ) ? sanitizeNablSettings(req.body) : {};

        const settings = await saveOrUpdatePdfSetting({
            tenantId,
            createdBy,
            selectedFontSize: fontSize,
            RowSpacing: rowSpacing,
            HighLow: Boolean(HighLow),
            HLinred: Boolean(HLinred),
            BoldRow: Boolean(BoldRow),
            showInvest: Boolean(showInvest),
            showCategory: parseBooleanSetting(showCategory, true),
            showTestHeading: parseBooleanSetting(showTestHeading, true),
            headermargin: String(layoutValues.headermargin),
            footermargin: String(layoutValues.footermargin),
            marginRight: String(layoutValues.marginRight),
            marginLeft: String(layoutValues.marginLeft),
            headerContentGap: layoutValues.headerContentGap,
            ...nablSettingsToSave,
        });

        return res.status(200).json(settings);
    } catch (error) {
        console.error('Error saving PDF settings:', error);
        return res.status(500).json({ message: 'Failed to save PDF settings' });
    }
};

const getCustomizationByReportId = async (req, res) => {
    try {
        // Extract reportId from the request
        const { reportId } = req.body;

        if (!reportId) {
            return res.status(400).json({ message: "Report ID is required" });
        }

        const tenantId = req.user?.tenantId?._id || req.user?.tenantId;

        // Find the document by reportId
        const customizationData = await customization.findOne({ reportId: reportId, tenantId });

        // Also fetch the tenant-level default settings as a fallback.
        // The general settings (font size, spacing, checkboxes, margins) are saved
        // to the defaultpdfsettings collection, so for a NEW report (no existing
        // customization record) we must fall back to those saved defaults instead
        // of returning 404 and losing all the user's saved settings.
        const defaultSettings = await defaultpdfsetting.findOne({ tenantId });

        if (!customizationData && !defaultSettings) {
            return res.status(404).json({ message: "No customization found for the given Report ID" });
        }

        // Build the result:
        // 1. Start with tenant-level default settings as the base (so new reports
        //    get the saved default font size, spacing, checkboxes, margins, etc.)
        // 2. Overlay report-specific customization values on top (so per-report
        //    overrides still take priority)
        const result = {};
        if (defaultSettings) {
            Object.assign(result, defaultSettings.toObject());
        }
        if (customizationData) {
            const customizationObj = customizationData.toObject();
            for (const [key, value] of Object.entries(customizationObj)) {
                // General settings are tenant defaults; report schema defaults
                // must not overwrite a value saved from Print Settings.
                if (key === 'selectedFontSize' || key === 'RowSpacing' || key === 'showCategory' || key === 'showTestHeading') {
                    if (defaultSettings && defaultSettings[key] !== undefined && defaultSettings[key] !== null) {
                        continue;
                    }
                }
                if (value !== undefined && value !== null) {
                    result[key] = value;
                }
            }
        }

        // Attach resolved NABL logo URL for active tenant / report
        result.nablLogoUrl = await resolveNablLogoForReport({ tenantId, reportId, user: req.user }) || '';

        // Return the merged document
        return res.status(200).json(result);
    } catch (error) {
        console.error("Error fetching customization data:", error);
        return res.status(500).json({ message: "Internal server error" });
    }
};

const invoicepdfgenerator = async (req, res) => {
    let { invoiceHtml, invoicecss, billnumber, bookingId, generatedBy, billingPrice } = req.body;
    const invoiceCreatorId = req.user.role === 'staff' ? req.user.parentUser : req.user._id;

    try {
        const pdfBuffer = await withQueuedPdfPage(`invoice-pdf:${bookingId || 'unknown'}`, async (page) => {
            const contentwithhtmlcss = `
        <html>
        <head>
        <style>
        @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
        *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
            font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
            -webkit-font-smoothing: antialiased;
            -moz-osx-font-smoothing: grayscale;
            text-rendering: optimizeLegibility;
        }
        ${invoicecss}
        </style>
        </head>
        <body>
        ${invoiceHtml}
        </body>
        </html>`;

            await page.setContent(contentwithhtmlcss, { waitUntil: 'domcontentloaded', timeout: pdfContentLoadTimeout });
            await waitForPdfDocumentReady(page);

            const renderStart = Date.now();
            const renderedPdf = await renderPdfWithFallback(page, {
                format: 'A4',
                printBackground: true,
                margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' }
            });
            updatePdfMetrics({ lastRenderMs: Date.now() - renderStart, lastPdfSizeBytes: renderedPdf.length });
            return renderedPdf;
        });

        const document = await invoices.findOneAndUpdate(
            {
                tenantId: getTenantIdFromUser(req.user),
                createdBy: invoiceCreatorId,
                bookingId: bookingId
            },
            {
                tenantId: getTenantIdFromUser(req.user),
                createdBy: invoiceCreatorId,
                invoiceCss: invoicecss,
                invoiceHtml: invoiceHtml,
                billNumber: billnumber,
                generatedBy,
                billingPrice,
                bookingId
            },
            {
                new: true,
                upsert: true
            }
        );

        if (!document) {
            return res.status(500).json({ message: "Internal server error" });
        }

        res.setHeader('Content-Type', 'application/pdf');
        const pdfFilenameUser = buildPdfFilename(bookingId);
        res.setHeader('Content-Disposition', `attachment; filename="${pdfFilenameUser}"; filename*=UTF-8''${encodeURIComponent(pdfFilenameUser)}`);
        res.setHeader('Content-Length', pdfBuffer.length);
        res.end(pdfBuffer);

    } catch (error) {
        console.error('Invoice PDF generation failed:', error);
        if (!res.headersSent) {
            res.status(500).json({ message: "Failed to generate invoice PDF" });
        }
    }

}

const getAllInvoices = async (req, res) => {
    try {
        let query = {
            tenantId: getTenantIdFromUser(req.user)
        };

        // Optional start and end date filtering
        const { start, end, bookingIds } = req.query;

        if (bookingIds !== undefined) {
            const ids = bookingIds.split(',').map((id) => id.trim()).filter(Boolean);
            if (ids.length > 0) query.bookingId = { $in: ids };
            else query.bookingId = { $in: [] };
        }

        if (start || end) {
            query.createdAt = {};
            if (start) {
                query.createdAt.$gte = new Date(start);
            }
            if (end) {
                // To include the entire end day, set time to end of the day
                const endDate = new Date(end);
                endDate.setHours(23, 59, 59, 999);
                query.createdAt.$lte = endDate;
            }
        } else if (bookingIds === undefined) {
            query.createdAt = {
                $gte: new Date(Date.now() - 24 * 60 * 60 * 1000),
                $lte: new Date()
            };
        }

        const invoicesList = await invoices.find(query).sort({ createdAt: -1 });

        res.status(200).json({
            success: true,
            total: invoicesList.length,
            data: invoicesList
        });

    } catch (error) {
        console.error(error);
        res.status(500).json({
            success: false,
            message: "Internal server error"
        });
    }
};

const certificatepdfgenerator = async (req, res) => {
    let { pdfHtml, pdfcss, userId } = req.body;

    // const getdoc = await certificates.findOne({ userId })

    // if (getdoc) {
    //     pdfHtml = getdoc.pdfHtml;
    //     pdfcss = getdoc.pdfcss;
    // }

    try {
        const pdfBuffer = await withQueuedPdfPage(`certificate-pdf:${userId || 'unknown'}`, async (page) => {
            const contentwithhtmlcss = `
        <html>
        <head>
        <style>
        @import url('https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,300;0,400;0,500;0,600;0,700;1,400&display=swap');
        *, *::before, *::after, html, body, table, tr, th, td, div, span, input, button, textarea, select, p, h1, h2, h3, h4, h5, h6 {
            font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
            -webkit-font-smoothing: antialiased;
            -moz-osx-font-smoothing: grayscale;
            text-rendering: optimizeLegibility;
        }
        ${pdfcss}
        .certificatedImgdiv {
        display: flex;
        }
        </style>
        </head>
        <body>
        ${pdfHtml}
        </body>
        </html>`;

            await page.setContent(contentwithhtmlcss, { waitUntil: 'domcontentloaded', timeout: pdfContentLoadTimeout });
            await waitForPdfDocumentReady(page);

            const renderStart = Date.now();
            const renderedPdf = await renderPdfWithFallback(page, {
                format: 'A4',
                printBackground: true,
                landscape: true,
                margin: { top: '0mm', bottom: '0mm', left: '0mm', right: '0mm' }
            });
            updatePdfMetrics({ lastRenderMs: Date.now() - renderStart, lastPdfSizeBytes: renderedPdf.length });
            return renderedPdf;
        });

        // if (!getdoc) {
        //     const document = await certificates.create({
        //         pdfcss: pdfcss,
        //         pdfHtml: pdfHtml,
        //         userId: userId
        //     })
        // }

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="final_report.pdf"');
        res.setHeader('Content-Length', pdfBuffer.length);
        res.end(pdfBuffer);

    } catch (error) {
        // console.log(error)
    }

}

// Rendering and letterhead helpers shared with the Smart Report (smartReport.controller.js)
const smartReportPdfTools = {
    withQueuedPdfPage,
    waitForPdfDocumentReady,
    addBackgroundToPdf,
    buildPdfFilename,
    resolveFormat5RenderSettings,
    resolveLetterheadBackgroundImage,
    resolveFranchiseLetterheadOverride,
};

export {
    checkReportDownloadEligibility,
    smartReportPdfTools,
    pdfgeneratorcontroller2,
    getpdfcontroller,
    savingPdfDatacontroller,
    savePdfSettingsController,
    getCustomizationByReportId,
    invoicepdfgenerator,
    certificatepdfgenerator,
    getAllInvoices,
    getpdfcontrolleruser,
    mergePdfsController,
    sanitizePdfHtmlContent,
    buildHtmlFromReport
};
