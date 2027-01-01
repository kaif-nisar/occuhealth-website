/**
 * Who may open which account, booking and report.
 *
 *  - A lab admin (and the admin's staff) works on their own lab (tenant) only.
 *  - A super franchisee, franchisee or sub franchisee (and their staff) works on
 *    their own account, the accounts below them, and the bookings of those accounts.
 *  - Entering results, signing off and accepting samples is lab work: only the lab
 *    admin and the admin's staff may do it.
 *
 * Every check reads the owner from the database, never from the request.
 */
import { User } from "../models/user.model.js";
import { newBooking } from "../models/NewBooking.model.js";
import { reports } from "../models/reportData.model.js";

const MAX_LEVELS = 8;
const BOOKING_SCOPE_SELECT = "_id bookingId tenantId createdBy subFranchiseeId";
const REPORT_SCOPE_SELECT = "_id bookingId tenantId createdBy";

const toId = (value) => String(value?._id ?? value ?? "").trim();
const isObjectId = (value) => /^[a-f\d]{24}$/i.test(value);
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const getTenantIdOf = (user) => toId(user?.tenantId);

/** The account a user acts for: staff act for the portal that employs them. */
export const getActorId = (user) =>
    user?.role === "staff" ? toId(user.parentUser) || toId(user._id) : toId(user?._id);

export const isLabAdminActor = (user) =>
    user?.role === "admin" || (user?.role === "staff" && user?.parentRole === "admin");

const isSalesStaff = (user) =>
    user?.role === "sales" || user?.staffType === "sales" || Boolean(user?.salesDesignation);

/** True when `accountId` is the actor's own account or sits anywhere below it. */
export async function isAccountInPortal(user, accountId) {
    const actorIds = new Set([getActorId(user), toId(user?._id)].filter(Boolean));
    const tenantId = getTenantIdOf(user);
    let frontier = [toId(accountId)].filter(isObjectId);
    const seen = new Set();

    for (let level = 0; level < MAX_LEVELS && frontier.length; level += 1) {
        if (frontier.some((id) => actorIds.has(id))) return true;
        frontier.forEach((id) => seen.add(id));
        const accounts = await User.find({ _id: { $in: frontier } })
            .select("tenantId createdBy parentUser")
            .lean();
        frontier = accounts
            .filter((account) => toId(account.tenantId) === tenantId)
            .flatMap((account) => [toId(account.parentUser), toId(account.createdBy)])
            .filter((id) => isObjectId(id) && !seen.has(id));
    }
    return false;
}

/** May this user open the given account? */
export async function canAccessAccount(user, accountId) {
    const id = toId(accountId);
    if (!isObjectId(id)) return false;
    if (id === toId(user?._id) || id === getActorId(user)) return true;
    if (isLabAdminActor(user)) {
        const account = await User.findById(id).select("tenantId").lean();
        return Boolean(account) && toId(account.tenantId) === getTenantIdOf(user);
    }
    return isAccountInPortal(user, id);
}

/**
 * Finds the booking (or report) a reference points at. The reference may be a
 * booking id, a booking _id or a report _id. Older reports can lack a tenantId;
 * then the lab of the booking, or of the account that created it, decides.
 */
async function resolveOwnership(reference) {
    const byId = isObjectId(reference);
    let booking = await newBooking
        .findOne(byId ? { $or: [{ bookingId: reference }, { _id: reference }] } : { bookingId: reference })
        .select(BOOKING_SCOPE_SELECT)
        .lean();
    let report = null;

    if (!booking) {
        report = await reports
            .findOne(byId ? { $or: [{ bookingId: reference }, { _id: reference }] } : { bookingId: reference })
            .select(REPORT_SCOPE_SELECT)
            .lean();
        if (!report) {
            // The report screens also match a booking id typed in another letter case.
            const sameIdAnyCase = { $regex: new RegExp(`^${escapeRegex(reference)}$`, "i") };
            booking = await newBooking.findOne({ bookingId: sameIdAnyCase }).select(BOOKING_SCOPE_SELECT).lean();
            if (!booking) {
                report = await reports.findOne({ bookingId: sameIdAnyCase }).select(REPORT_SCOPE_SELECT).lean();
            }
        }
        if (report?.bookingId) {
            booking = await newBooking.findOne({ bookingId: report.bookingId }).select(BOOKING_SCOPE_SELECT).lean();
        }
    }

    const source = booking || report;
    if (!source) return null;

    let tenantId = toId(booking?.tenantId) || toId(report?.tenantId);
    if (!tenantId && isObjectId(toId(source.createdBy))) {
        const creator = await User.findById(source.createdBy).select("tenantId").lean();
        tenantId = toId(creator?.tenantId);
    }
    return { tenantId, accounts: [booking?.subFranchiseeId, source.createdBy].map(toId).filter(Boolean) };
}

/** "missing" (no such booking), "allowed" or "denied". */
export async function checkBookingAccess(user, reference) {
    const ownership = await resolveOwnership(reference);
    if (!ownership) return "missing";
    if (!ownership.tenantId || ownership.tenantId !== getTenantIdOf(user)) return "denied";
    // Sales staff are limited by the report wallet guard, as before.
    if (isLabAdminActor(user) || isSalesStaff(user)) return "allowed";
    for (const accountId of ownership.accounts) {
        if (await isAccountInPortal(user, accountId)) return "allowed";
    }
    return "denied";
}

const asList = (value) => (Array.isArray(value) ? value : [value]);

/**
 * Route guard: every booking or report named in the request must be open to the
 * user. Unknown references pass, so the controller gives its own "not found".
 */
export const requireBookingAccess = (getReferences) => async (req, res, next) => {
    try {
        const values = asList(getReferences(req)).flat(Infinity).filter((value) => value !== undefined && value !== null);
        if (values.some((value) => typeof value === "object")) {
            return res.status(400).json({ success: false, message: "Invalid booking ID" });
        }
        const references = new Set(values.map((value) => String(value).trim()).filter(Boolean));
        for (const reference of references) {
            if (await checkBookingAccess(req.user, reference) === "denied") {
                return res.status(404).json({ success: false, message: "Booking not found" });
            }
        }
        return next();
    } catch (error) {
        return next(error);
    }
};

/**
 * Route guard: every account id named in the request must be the user's own or
 * below it. Empty values and words such as "all" are left to the controller.
 */
export const requireAccountAccess = (getAccountIds) => async (req, res, next) => {
    try {
        const ids = new Set(asList(getAccountIds(req)).flat(Infinity).map(toId).filter(isObjectId));
        for (const id of ids) {
            if (!(await canAccessAccount(req.user, id))) {
                return res.status(403).json({ success: false, message: "You don't have permission to access this account" });
            }
        }
        return next();
    } catch (error) {
        return next(error);
    }
};

/** Route guard: lab work (results, sign-off, sample acceptance) is for the lab itself. */
export const requireLabTeam = (req, res, next) => {
    if (isLabAdminActor(req.user) && !(req.user.role === "staff" && isSalesStaff(req.user))) return next();
    return res.status(403).json({ success: false, message: "Only the lab can do this" });
};
