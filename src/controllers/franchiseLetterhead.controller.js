import fs from "fs/promises";
import fetch from "node-fetch";
import { PDFDocument } from "pdf-lib";
import { FranchiseLetterhead } from "../models/franchiseLetterhead.model.js";
import { User } from "../models/user.model.js";
import { uploadOnCloudinary, deleteFromCloudinary, buildCloudinaryImageUrl } from "../utils/cloudinary.js";
import { isAdminActor } from "../services/bookingFinance.service.js";
import {
    FRANCHISE_ROLES,
    FRANCHISE_LAYOUT_LIMITS,
    resolveFranchiseLetterheadForReport,
    isObjectIdLike,
    toIdString,
} from "../services/franchiseLetterhead.service.js";

// Print Settings > Franchise Letterheads: the lab (admin, or admin staff with
// "manage tests") gives a franchisee its own letterhead. The PDF side is in
// pdfgenerator.controller.js (applyFranchiseLetterhead*).

const MAX_LETTERHEAD_BYTES = 15 * 1024 * 1024;
const CLOUDINARY_FOLDER = "franchise-letterheads";
const VERIFY_FETCH_TIMEOUT_MS = 20000;

// ---------------------------------------------------------------------------
// Upload checks. The PDFs stamp the letterhead with pdf-lib, which embeds only JPEG and PNG.
// A franchise letterhead is therefore always stored as a JPEG / PNG that pdf-lib has already
// embedded once: JPEG / PNG uploads are checked as they are; any other image (WebP, HEIC,
// AVIF, GIF, BMP, SVG, TIFF) is validated by Cloudinary and stored as Cloudinary's PNG of it.
// Nothing here decodes images with @napi-rs/canvas: its loadImage hangs on some damaged
// files and crashes the process on others.
// ---------------------------------------------------------------------------

const isJpegBytes = (bytes) => bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
const isPngBytes = (bytes) => bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;

// 'jpg' | 'png' | 'other' (a known image format pdf-lib cannot take) | '' (not an image).
const detectImageKind = (bytes) => {
    if (!bytes || bytes.length < 12) return "";
    if (isJpegBytes(bytes)) return "jpg";
    if (isPngBytes(bytes)) return "png";
    const ascii = (start, end) => bytes.subarray(start, end).toString("latin1");
    if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "other";
    if (ascii(0, 4) === "GIF8") return "other";
    if (ascii(0, 2) === "BM") return "other";
    if (ascii(4, 8) === "ftyp") return "other"; // AVIF / HEIC / HEIF
    if (ascii(0, 4) === "II*\u0000" || ascii(0, 4) === "MM\u0000*") return "other"; // TIFF
    const head = bytes.subarray(0, 1024).toString("utf8").toLowerCase();
    if (head.includes("<svg")) return "other";
    return "";
};

const canPdfEmbed = async (bytes, kind) => {
    try {
        const doc = await PDFDocument.create();
        if (kind === "jpg") await doc.embedJpg(bytes);
        else await doc.embedPng(bytes);
        return true;
    } catch (_) {
        return false;
    }
};

const fetchBytes = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VERIFY_FETCH_TIMEOUT_MS);
    try {
        const response = await fetch(url, { signal: controller.signal, size: MAX_LETTERHEAD_BYTES * 4 });
        if (!response.ok) return null;
        return Buffer.from(await response.arrayBuffer());
    } catch (_) {
        return null;
    } finally {
        clearTimeout(timer);
    }
};

class LetterheadUploadError extends Error {}

const getTenantId = (user) => toIdString(user?.tenantId?._id || user?.tenantId);
const getActorId = (user) => toIdString(user?._id);

const parseBoolean = (value, fallback) => {
    if (value === undefined || value === null || value === "") return fallback;
    if (value === true || value === false) return value;
    const text = String(value).trim().toLowerCase();
    if (["true", "1", "on", "yes"].includes(text)) return true;
    if (["false", "0", "off", "no"].includes(text)) return false;
    return fallback;
};

const removeTempFile = async (file) => {
    if (!file?.path) return;
    try {
        await fs.unlink(file.path);
    } catch (_) {
        // already gone
    }
};

const deleteAssetQuietly = async (publicId, resourceType = "image") => {
    if (!publicId) return;
    try {
        await deleteFromCloudinary(publicId, { resourceType });
    } catch (error) {
        console.warn(`[Franchise letterhead] Could not delete Cloudinary asset ${publicId}:`, error?.message || error);
    }
};

const toClientLetterhead = (doc) => {
    if (!doc) return null;
    return {
        id: String(doc._id),
        franchiseeId: String(doc.franchiseeId),
        url: doc.url,
        originalName: doc.originalName || "",
        isActive: doc.isActive !== false,
        applyToSubFranchisees: doc.applyToSubFranchisees !== false,
        useCustomLayout: Boolean(doc.useCustomLayout),
        headermargin: doc.headermargin ?? null,
        footermargin: doc.footermargin ?? null,
        marginLeft: doc.marginLeft ?? null,
        marginRight: doc.marginRight ?? null,
        headerContentGap: doc.headerContentGap ?? null,
        updatedAt: doc.updatedAt || null,
    };
};

// Only the lab manages franchise letterheads: never a franchisee or their staff.
const ensureLabActor = (req, res) => {
    if (!req.user || !isAdminActor(req.user)) {
        res.status(403).json({ success: false, message: "Only the lab admin can manage franchise letterheads." });
        return false;
    }
    if (!getTenantId(req.user)) {
        res.status(400).json({ success: false, message: "Lab account could not be identified." });
        return false;
    }
    return true;
};

const findTenantFranchisee = (tenantId, franchiseeId) =>
    User.findOne({ _id: franchiseeId, tenantId, role: { $in: FRANCHISE_ROLES } })
        .select("fullName username role city parentUser")
        .lean();

/**
 * GET /api/v1/user/franchise-letterheads
 * Every franchise account of the lab, each with its letterhead (or null).
 */
const listFranchiseLetterheads = async (req, res) => {
    if (!ensureLabActor(req, res)) return;
    const tenantId = getTenantId(req.user);

    try {
        const [franchisees, letterheads, labAdmins] = await Promise.all([
            User.find({ tenantId, role: { $in: FRANCHISE_ROLES } })
                .select("fullName username role city parentUser isActive")
                .sort({ fullName: 1 })
                .lean(),
            FranchiseLetterhead.find({ tenantId }).lean(),
            User.find({ tenantId, role: "admin" }).select("_id").lean(),
        ]);

        const nameById = new Map(franchisees.map((user) => [String(user._id), user.fullName || user.username || ""]));
        const adminIds = new Set(labAdmins.map((user) => String(user._id)));
        const letterheadByFranchisee = new Map(letterheads.map((doc) => [String(doc.franchiseeId), doc]));

        const data = franchisees.map((user) => {
            const parentId = toIdString(user.parentUser);
            return {
                id: String(user._id),
                fullName: user.fullName || "",
                username: user.username || "",
                role: user.role,
                city: user.city || "",
                isActive: user.isActive !== false,
                parentId,
                parentName: parentId && !adminIds.has(parentId) ? (nameById.get(parentId) || "") : "",
                letterhead: toClientLetterhead(letterheadByFranchisee.get(String(user._id))),
            };
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        console.error("[Franchise letterhead] List failed:", error);
        return res.status(500).json({ success: false, message: "Could not load franchise letterheads." });
    }
};

/**
 * POST /api/v1/user/franchise-letterheads/:franchiseeId   (multipart/form-data)
 * Creates or updates a franchisee's letterhead. Fields: letterhead (image file; required
 * the first time), isActive, applyToSubFranchisees, useCustomLayout and the layout values.
 */
const saveFranchiseLetterhead = async (req, res) => {
    const file = req.files?.letterhead?.[0] || null;

    if (!ensureLabActor(req, res)) {
        await removeTempFile(file);
        return;
    }

    const tenantId = getTenantId(req.user);
    const actorId = getActorId(req.user);
    const franchiseeId = String(req.params.franchiseeId || "").trim();
    let uploadedAsset = null;

    try {
        if (!isObjectIdLike(franchiseeId)) {
            await removeTempFile(file);
            return res.status(400).json({ success: false, message: "Please select a valid franchisee." });
        }

        const franchisee = await findTenantFranchisee(tenantId, franchiseeId);
        if (!franchisee) {
            await removeTempFile(file);
            return res.status(404).json({ success: false, message: "Franchisee not found in your lab." });
        }

        const existing = await FranchiseLetterhead.findOne({ tenantId, franchiseeId }).lean();

        if (!file && !existing) {
            return res.status(400).json({ success: false, message: "Please choose a letterhead image to upload." });
        }

        const body = req.body || {};
        const useCustomLayout = parseBoolean(body.useCustomLayout, existing?.useCustomLayout ?? false);
        const update = {
            isActive: parseBoolean(body.isActive, existing?.isActive ?? true),
            applyToSubFranchisees: parseBoolean(body.applyToSubFranchisees, existing?.applyToSubFranchisees ?? true),
            useCustomLayout,
            updatedBy: actorId || undefined,
        };

        for (const [key, [min, max]] of Object.entries(FRANCHISE_LAYOUT_LIMITS)) {
            const raw = body[key];
            const provided = raw !== undefined && raw !== null && String(raw).trim() !== "";
            const value = Number(raw);
            const valid = provided && Number.isFinite(value) && value >= min && value <= max;

            if (useCustomLayout && !valid) {
                await removeTempFile(file);
                return res.status(400).json({
                    success: false,
                    message: `Please enter a ${min}-${max} cm value for ${key}.`,
                });
            }
            if (valid) update[key] = value;
        }

        if (file) {
            if (!String(file.mimetype || "").toLowerCase().startsWith("image/")) {
                await removeTempFile(file);
                return res.status(400).json({ success: false, message: "Only image files can be used as a letterhead." });
            }
            if (Number(file.size) > MAX_LETTERHEAD_BYTES) {
                await removeTempFile(file);
                return res.status(400).json({ success: false, message: "The letterhead image must be 15 MB or smaller." });
            }

            const bytes = await fs.readFile(file.path);
            const kind = detectImageKind(bytes);
            if (!kind) {
                await removeTempFile(file);
                return res.status(400).json({ success: false, message: "This file is not an image. Please upload a JPG or PNG letterhead." });
            }
            // A JPEG / PNG pdf-lib cannot embed is damaged: refused here, not discovered later
            // on a report that went out without its letterhead.
            if (kind !== "other" && !(await canPdfEmbed(bytes, kind))) {
                await removeTempFile(file);
                return res.status(400).json({
                    success: false,
                    message: "This image file looks damaged. Please export the letterhead again as JPG or PNG.",
                });
            }

            // uploadOnCloudinary removes the temp file, whether the upload works or not.
            try {
                uploadedAsset = await uploadOnCloudinary(file.path, {
                    resourceType: "image",
                    folder: CLOUDINARY_FOLDER,
                    uniqueFilename: true,
                });
            } catch (uploadError) {
                const httpCode = Number(uploadError?.http_code || uploadError?.error?.http_code || 0);
                if (httpCode >= 400 && httpCode < 500) {
                    throw new LetterheadUploadError("This image could not be processed. Please upload a JPG or PNG letterhead.");
                }
                throw uploadError;
            }
            if (!uploadedAsset?.secure_url) {
                throw new Error("Cloudinary did not return an image URL");
            }

            let letterheadUrl = uploadedAsset.secure_url;
            if (kind === "other") {
                // Cloudinary's PNG of the image, checked the way the PDFs will use it.
                letterheadUrl = buildCloudinaryImageUrl(uploadedAsset.public_id, { format: "png" });
                const pngBytes = letterheadUrl ? await fetchBytes(letterheadUrl) : null;
                if (!pngBytes || !isPngBytes(pngBytes) || !(await canPdfEmbed(pngBytes, "png"))) {
                    await deleteAssetQuietly(uploadedAsset.public_id, "image");
                    uploadedAsset = null;
                    throw new LetterheadUploadError("This image could not be converted for the PDF. Please upload a JPG or PNG letterhead.");
                }
            }

            update.url = letterheadUrl;
            update.publicId = uploadedAsset.public_id || "";
            update.resourceType = "image";
            update.originalName = String(file.originalname || "").slice(0, 200);
        }

        let saved;
        try {
            saved = await FranchiseLetterhead.findOneAndUpdate(
                { tenantId, franchiseeId },
                { $set: update, $setOnInsert: { createdBy: actorId || undefined } },
                { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
            ).lean();
        } catch (dbError) {
            if (uploadedAsset?.public_id) await deleteAssetQuietly(uploadedAsset.public_id, "image");
            uploadedAsset = null;
            throw dbError;
        }

        // The replaced image is no longer used by any report: remove it.
        if (uploadedAsset && existing?.publicId && existing.publicId !== uploadedAsset.public_id) {
            await deleteAssetQuietly(existing.publicId, existing.resourceType || "image");
        }

        return res.status(200).json({
            success: true,
            message: file ? "Franchise letterhead uploaded." : "Franchise letterhead settings saved.",
            data: toClientLetterhead(saved),
        });
    } catch (error) {
        await removeTempFile(file);
        if (error instanceof LetterheadUploadError) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error("[Franchise letterhead] Save failed:", error);
        return res.status(500).json({ success: false, message: "Could not save the franchise letterhead. Please try again." });
    }
};

/**
 * DELETE /api/v1/user/franchise-letterheads/:franchiseeId
 * Removes the franchisee's letterhead: its reports go back to the lab's letterhead.
 */
const deleteFranchiseLetterhead = async (req, res) => {
    if (!ensureLabActor(req, res)) return;
    const tenantId = getTenantId(req.user);
    const franchiseeId = String(req.params.franchiseeId || "").trim();

    if (!isObjectIdLike(franchiseeId)) {
        return res.status(400).json({ success: false, message: "Please select a valid franchisee." });
    }

    try {
        const removed = await FranchiseLetterhead.findOneAndDelete({ tenantId, franchiseeId }).lean();
        if (!removed) {
            return res.status(404).json({ success: false, message: "This franchisee has no letterhead." });
        }
        await deleteAssetQuietly(removed.publicId, removed.resourceType || "image");
        return res.status(200).json({ success: true, message: "Franchise letterhead removed. Reports now use the lab letterhead." });
    } catch (error) {
        console.error("[Franchise letterhead] Delete failed:", error);
        return res.status(500).json({ success: false, message: "Could not remove the franchise letterhead. Please try again." });
    }
};

/**
 * GET /api/v1/user/franchise-letterheads/for-report?reportId=...
 * The franchisee a report belongs to and the letterhead its PDFs are printed on.
 */
const getFranchiseLetterheadForReport = async (req, res) => {
    if (!ensureLabActor(req, res)) return;
    const tenantId = getTenantId(req.user);
    const reportRef = String(req.query.reportId || req.query.bookingId || "").trim();

    if (!reportRef) {
        return res.status(200).json({ success: true, data: { owner: null, letterhead: null, inherited: false } });
    }

    try {
        const resolved = await resolveFranchiseLetterheadForReport({
            tenantId,
            reportId: isObjectIdLike(reportRef) ? reportRef : null,
            bookingId: reportRef,
        });

        const ownerIds = [resolved.ownerId, toIdString(resolved.letterhead?.franchiseeId)].filter(Boolean);
        const accounts = ownerIds.length
            ? await User.find({ _id: { $in: ownerIds }, tenantId }).select("fullName username role").lean()
            : [];
        const describe = (id) => {
            const account = accounts.find((user) => String(user._id) === id);
            return account ? { id, fullName: account.fullName || account.username || "", role: account.role } : null;
        };

        return res.status(200).json({
            success: true,
            data: {
                owner: resolved.ownerId ? describe(resolved.ownerId) : null,
                letterhead: resolved.letterhead
                    ? { ...toClientLetterhead(resolved.letterhead), franchisee: describe(String(resolved.letterhead.franchiseeId)) }
                    : null,
                inherited: resolved.inherited,
            },
        });
    } catch (error) {
        console.error("[Franchise letterhead] Report lookup failed:", error);
        return res.status(500).json({ success: false, message: "Could not check this report's franchise letterhead." });
    }
};

export {
    listFranchiseLetterheads,
    saveFranchiseLetterhead,
    deleteFranchiseLetterhead,
    getFranchiseLetterheadForReport,
};
