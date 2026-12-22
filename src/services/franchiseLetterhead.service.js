import mongoose from "mongoose";
import { FranchiseLetterhead } from "../models/franchiseLetterhead.model.js";
import { newBooking } from "../models/NewBooking.model.js";
import { reports } from "../models/reportData.model.js";
import { User } from "../models/user.model.js";

// Which franchise letterhead a report is printed on.
//
// A booking belongs to `subFranchiseeId` when it is set (the franchisee the lab or a parent
// franchisee booked for), otherwise to `createdBy` (the portal that booked it; staff book
// under their parent account). From that account the hierarchy is walked up through
// parentUser: the first franchisee with an active letterhead wins. A letterhead found on a
// parent franchisee only counts when it is set to apply to sub-franchisees.

export const FRANCHISE_ROLES = Object.freeze(["superFranchisee", "franchisee", "subFranchisee"]);

// Same ranges as the lab's layout fields on Print Settings.
export const FRANCHISE_LAYOUT_LIMITS = Object.freeze({
    headermargin: [0, 10],
    footermargin: [0, 6],
    marginLeft: [0, 4],
    marginRight: [0, 4],
    headerContentGap: [0.1, 10],
});

const MAX_HIERARCHY_DEPTH = 8;

const isObjectIdLike = (value) => {
    if (!value) return false;
    const raw = value?._id ?? value;
    return mongoose.Types.ObjectId.isValid(String(raw)) && /^[a-f0-9]{24}$/i.test(String(raw));
};

const toIdString = (value) => {
    if (!value) return "";
    const raw = value?._id ?? value;
    return isObjectIdLike(raw) ? String(raw) : "";
};

/**
 * The layout a franchise letterhead brings with it, or null when the lab's layout applies.
 * Values are clamped to the Print Settings ranges; margins are strings like the lab's.
 */
export const getFranchiseLayoutOverrides = (letterhead) => {
    if (!letterhead?.useCustomLayout) return null;

    const overrides = {};
    for (const [key, [min, max]] of Object.entries(FRANCHISE_LAYOUT_LIMITS)) {
        const value = Number(letterhead[key]);
        if (letterhead[key] === null || letterhead[key] === undefined || !Number.isFinite(value)) continue;
        const clamped = Math.min(max, Math.max(min, value));
        overrides[key] = key === "headerContentGap" ? clamped : String(clamped);
    }
    return Object.keys(overrides).length ? overrides : null;
};

// The accounts a booking belongs to, most specific first.
const findBookingOwnerIds = async ({ tenantId, bookingId, reportId }) => {
    const bookingRef = String(bookingId ?? "").trim();
    let booking = null;

    if (bookingRef) {
        booking = await newBooking.findOne({ tenantId, bookingId: bookingRef })
            .select("subFranchiseeId createdBy")
            .lean();
    }

    let report = null;
    if (!booking) {
        if (isObjectIdLike(reportId)) {
            report = await reports.findOne({ _id: toIdString(reportId), tenantId })
                .select("bookingId subFranchiseeId createdBy")
                .lean();
        }
        if (!report && bookingRef) {
            report = await reports.findOne({ tenantId, bookingId: bookingRef })
                .select("bookingId subFranchiseeId createdBy")
                .lean();
        }
        if (report?.bookingId && String(report.bookingId) !== bookingRef) {
            booking = await newBooking.findOne({ tenantId, bookingId: String(report.bookingId) })
                .select("subFranchiseeId createdBy")
                .lean();
        }
    }

    const source = booking || report;
    if (!source) return [];

    const ids = [toIdString(source.subFranchiseeId), toIdString(source.createdBy)].filter(Boolean);
    return [...new Set(ids)];
};

// Franchise accounts from the booking owner up to the lab, nearest first.
const buildFranchiseChain = async ({ tenantId, startIds }) => {
    const chain = [];
    const visited = new Set();

    for (const startId of startIds) {
        let currentId = startId;
        let depth = 0;

        while (currentId && !visited.has(currentId) && depth < MAX_HIERARCHY_DEPTH) {
            visited.add(currentId);
            depth += 1;

            const account = await User.findOne({ _id: currentId, tenantId })
                .select("role parentUser createdBy")
                .lean();
            if (!account || account.role === "admin") break;

            if (FRANCHISE_ROLES.includes(account.role)) {
                chain.push(currentId);
            }
            currentId = toIdString(account.parentUser) || toIdString(account.createdBy);
        }
    }

    return chain;
};

/**
 * Resolves the franchise letterhead a report is printed on.
 *
 * @returns {Promise<{
 *   ownerId: string,                 // nearest franchise account of the booking ('' if none)
 *   letterhead: object | null,       // the active letterhead that applies (lean doc)
 *   inherited: boolean               // true when it comes from a parent franchisee
 * }>}
 * Database errors are thrown: a report is never silently printed on the wrong letterhead.
 */
export const resolveFranchiseLetterheadForReport = async ({ tenantId, bookingId, reportId } = {}) => {
    const empty = { ownerId: "", letterhead: null, inherited: false };
    const tenant = toIdString(tenantId);
    if (!tenant) return empty;

    const startIds = await findBookingOwnerIds({ tenantId: tenant, bookingId, reportId });
    if (!startIds.length) return empty;

    const chain = await buildFranchiseChain({ tenantId: tenant, startIds });
    if (!chain.length) return empty;

    const letterheads = await FranchiseLetterhead.find({
        tenantId: tenant,
        franchiseeId: { $in: chain },
        isActive: true,
    }).lean();

    const byFranchisee = new Map(letterheads.map((doc) => [String(doc.franchiseeId), doc]));
    for (let index = 0; index < chain.length; index++) {
        const doc = byFranchisee.get(chain[index]);
        if (!doc || !String(doc.url || "").trim()) continue;
        if (index > 0 && doc.applyToSubFranchisees === false) continue;
        return { ownerId: chain[0], letterhead: doc, inherited: index > 0 };
    }

    return { ownerId: chain[0], letterhead: null, inherited: false };
};

/** The letterhead saved for one franchisee of the tenant (active or not), or null. */
export const getFranchiseLetterheadByFranchisee = async ({ tenantId, franchiseeId } = {}) => {
    const tenant = toIdString(tenantId);
    const franchisee = toIdString(franchiseeId);
    if (!tenant || !franchisee) return null;
    return FranchiseLetterhead.findOne({ tenantId: tenant, franchiseeId: franchisee }).lean();
};

export { isObjectIdLike, toIdString };
