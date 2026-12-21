import fetch from 'node-fetch';
import { PDFDocument } from 'pdf-lib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { Template } from '../models/template.model.js';

// The lab's letterhead is stamped behind every page of a report PDF with pdf-lib.
//
// Letterheads are uploaded through <input accept="image/*">, so a lab can upload WebP,
// AVIF, GIF, BMP or SVG. The browser shows any of them on the report page, but pdf-lib
// embeds only JPEG and PNG: anything else made the PDF go out with no letterhead and no
// error. A letterhead that was deleted or replaced (its old URL still saved with older
// reports) did the same. This module loads the image, redraws it as PNG when pdf-lib
// cannot take it as it is, and finds a letterhead of the lab that really loads.

const FETCH_TIMEOUT_MS = 15000;
const FETCH_ATTEMPTS = 2;
const FETCH_RETRY_DELAY_MS = 400;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
// Longest side kept when an image is redrawn: A4 at 300 dpi is 2480 x 3508 px.
const MAX_REDRAW_EDGE_PX = 3508;
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX_ENTRIES = 40;

// source URL -> { expires, promise } (the promise is shared by concurrent requests)
const letterheadCache = new Map();

const isJpeg = (bytes) => bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
const isPng = (bytes) => bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
const isDataUrl = (value) => /^data:/i.test(value);

const describeSource = (source) => (isDataUrl(source) ? 'inline data URL' : source);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// An absolute http(s) URL or a data:image URL, or '' when the value cannot be loaded.
// A path such as /uploads/x.png is resolved against the site origin when one is known.
const toLetterheadSource = (value, origin = '') => {
    const source = String(value ?? '').trim();
    if (!source) return '';
    if (/^data:image\//i.test(source)) return source;
    if (/^https?:\/\//i.test(source)) return source;
    if (source.startsWith('//')) return `https:${source}`;

    const base = String(origin || '').trim();
    if (/^https?:\/\//i.test(base)) {
        try {
            return new URL(source, base.endsWith('/') ? base : `${base}/`).href;
        } catch (_) {
            return '';
        }
    }
    return '';
};

const decodeDataUrl = (source) => {
    const comma = source.indexOf(',');
    if (comma === -1) return null;
    const meta = source.slice(0, comma);
    const data = source.slice(comma + 1);
    return /;base64/i.test(meta)
        ? Buffer.from(data, 'base64')
        : Buffer.from(decodeURIComponent(data), 'utf8');
};

const downloadImage = async (url) => {
    let lastError = '';
    for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
            const response = await fetch(url, { signal: controller.signal, size: MAX_IMAGE_BYTES });
            if (response.ok) {
                const bytes = Buffer.from(await response.arrayBuffer());
                if (bytes.length) return bytes;
                lastError = 'empty response';
            } else {
                lastError = `HTTP ${response.status}`;
                // A deleted image stays deleted: only a server-side error is worth a retry.
                if (response.status >= 400 && response.status < 500) break;
            }
        } catch (error) {
            lastError = error?.name === 'AbortError' ? `timed out after ${FETCH_TIMEOUT_MS}ms` : (error?.message || String(error));
        } finally {
            clearTimeout(timer);
        }
        if (attempt < FETCH_ATTEMPTS) await sleep(FETCH_RETRY_DELAY_MS);
    }
    console.warn(`[Letterhead] Could not download ${url}: ${lastError}`);
    return null;
};

const canEmbed = async (bytes, kind) => {
    try {
        const doc = await PDFDocument.create();
        if (kind === 'jpg') await doc.embedJpg(bytes);
        else await doc.embedPng(bytes);
        return true;
    } catch (_) {
        return false;
    }
};

// WebP, AVIF, GIF, BMP, SVG, or a JPEG / PNG pdf-lib rejects: draw it once and keep it as PNG.
const redrawAsPng = async (bytes) => {
    const image = await loadImage(bytes);
    const width = Math.round(Number(image?.width) || 0);
    const height = Math.round(Number(image?.height) || 0);
    if (!width || !height) return null;

    const scale = Math.min(1, MAX_REDRAW_EDGE_PX / Math.max(width, height));
    const canvas = createCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return Buffer.from(await canvas.encode('png'));
};

const toEmbeddableImage = async (bytes, source) => {
    if (isJpeg(bytes) && await canEmbed(bytes, 'jpg')) return { bytes, kind: 'jpg' };
    if (isPng(bytes) && await canEmbed(bytes, 'png')) return { bytes, kind: 'png' };

    try {
        const png = await redrawAsPng(bytes);
        if (png && await canEmbed(png, 'png')) return { bytes: png, kind: 'png' };
    } catch (error) {
        console.warn(`[Letterhead] ${describeSource(source)} is not a readable image: ${error?.message || error}`);
        return null;
    }
    console.warn(`[Letterhead] ${describeSource(source)} could not be turned into an image the PDF can carry.`);
    return null;
};

const loadUncached = async (source) => {
    try {
        const bytes = isDataUrl(source) ? decodeDataUrl(source) : await downloadImage(source);
        if (!bytes || !bytes.length) return null;
        return await toEmbeddableImage(bytes, source);
    } catch (error) {
        console.warn(`[Letterhead] Loading ${describeSource(source)} failed: ${error?.message || error}`);
        return null;
    }
};

/**
 * Loads a letterhead image as bytes pdf-lib can embed.
 * @returns {Promise<{ bytes: Buffer, kind: 'jpg' | 'png' } | null>} null when it cannot be used.
 */
const loadLetterheadImage = async (value, { origin = '' } = {}) => {
    const source = toLetterheadSource(value, origin);
    if (!source) {
        if (String(value ?? '').trim()) {
            console.warn(`[Letterhead] ${describeSource(String(value).trim())} is not a URL that can be loaded.`);
        }
        return null;
    }

    // Data URLs are decoded in place; caching them would only hold a second copy.
    if (isDataUrl(source)) return loadUncached(source);

    const now = Date.now();
    const cached = letterheadCache.get(source);
    if (cached && cached.expires > now) return cached.promise;
    if (cached) letterheadCache.delete(source);

    const promise = loadUncached(source);
    letterheadCache.set(source, { expires: now + CACHE_TTL_MS, promise });

    // Only a letterhead that loaded is kept, so a failure is retried on the next request.
    promise.then((image) => {
        if (!image && letterheadCache.get(source)?.promise === promise) letterheadCache.delete(source);
    });

    while (letterheadCache.size > CACHE_MAX_ENTRIES) {
        letterheadCache.delete(letterheadCache.keys().next().value);
    }

    return promise;
};

/**
 * Finds a letterhead of the lab that loads and can be embedded. Candidates, in order:
 * the `preferred` values (the image the request names, the one saved with the report),
 * then every letterhead the lab has uploaded, in the order the report pages list them.
 *
 * @returns {Promise<{ url: string, candidates: string[] }>} `url` is '' when none loads;
 *   `candidates` is empty when the lab has no letterhead at all.
 *   A database error is thrown, not reported as "no letterhead".
 */
const resolveUsableLetterhead = async ({ tenantId, preferred = [], origin = '' } = {}) => {
    const candidates = [];
    const addCandidate = (value) => {
        const raw = String(value ?? '').trim();
        if (!raw) return;
        const source = toLetterheadSource(raw, origin) || raw;
        if (!candidates.includes(source)) candidates.push(source);
    };

    (Array.isArray(preferred) ? preferred : [preferred]).forEach(addCandidate);

    if (tenantId) {
        const templates = await Template.find({ tenantId }).select('template').lean();
        templates.forEach((templateDoc) => addCandidate(templateDoc?.template));
    }

    for (const candidate of candidates) {
        const image = await loadLetterheadImage(candidate, { origin });
        if (image) return { url: candidate, candidates };
    }

    return { url: '', candidates };
};

export { loadLetterheadImage, resolveUsableLetterhead, toLetterheadSource };
