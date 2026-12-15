/**
 * Report download wallet guard for the sales staff portal.
 *
 * Sales staff see the reports of every franchisee in their hierarchy. A report
 * may be downloaded only while every wallet tied to its booking is ₹0 or above:
 *   - the account the booking was billed to (`subFranchiseeId`), and
 *   - the account that placed the booking (`createdBy`).
 * Lab-owner (admin) accounts have no prepaid wallet and are skipped.
 *
 * The rule is enforced on the server, on every route a sales staff user can use
 * to get report content (PDF, merged PDF, report data). Wallets are read fresh
 * from the database on each request, and the guard fails closed: if the booking
 * or its accounts cannot be resolved, or the database check errors, the
 * download is refused with a message that says why.
 */
import { User } from "../models/user.model.js";
import { newBooking } from "../models/NewBooking.model.js";
import { reports } from "../models/reportData.model.js";
import { isAdminActor } from "./bookingFinance.service.js";

export const REPORT_GUARD_CODES = Object.freeze({
    NEGATIVE_WALLET: "NEGATIVE_WALLET_BALANCE",
    UNVERIFIED: "REPORT_WALLET_UNVERIFIED",
});

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;
const BOOKING_SELECT = "_id bookingId tenantId subFranchiseeId createdBy";
const ACCOUNT_SELECT = "_id fullName username clinicName role parentRole parentUser bookingWallet";

const toKey = (value) => {
    if (value === undefined || value === null) return "";
    if (typeof value === "object" && value._id) return String(value._id).trim();
    return String(value).trim();
};

const formatRupees = (amount) =>
    `₹${Math.abs(Number(amount) || 0).toLocaleString("en-IN", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    })}`;

const accountLabel = (account) => {
    const name = account?.clinicName || account?.fullName || account?.username || "Franchisee";
    return account?.username ? `${name} (@${account.username})` : name;
};

const walletOf = (account) => {
    const balance = Number(account?.bookingWallet);
    return Number.isFinite(balance) ? balance : 0;
};

/**
 * True for sales portal staff (TH / ASM / RSM / ZSM). Lab owners are never
 * treated as sales staff, even if a sales designation is set on them.
 */
export function isSalesStaffUser(user) {
    if (!user) return false;
    const role = String(user.role || "").toLowerCase();
    if (role === "admin" || role === "superadmin") return false;
    if (role === "sales") return true;
    return String(user.staffType || "").toLowerCase() === "sales" || Boolean(user.salesDesignation);
}

async function findBooking(filter, tenantId) {
    if (tenantId) {
        const scoped = await newBooking.findOne({ ...filter, tenantId }).select(BOOKING_SELECT).lean();
        if (scoped) return scoped;
    }
    // bookingId and _id are globally unique, so an unscoped lookup is unambiguous.
    return newBooking.findOne(filter).select(BOOKING_SELECT).lean();
}

async function findReport(filter, tenantId) {
    if (tenantId) {
        const scoped = await reports.findOne({ ...filter, tenantId }).select("_id bookingId").lean();
        if (scoped) return scoped;
    }
    return reports.findOne(filter).select("_id bookingId").lean();
}

/**
 * Resolves a booking from any identifier the report routes receive:
 * booking _id, report _id, or the display booking ID (e.g. "OH24120001").
 */
export async function resolveBookingForReport(identifier, tenantId = null) {
    const key = toKey(identifier);
    if (!key) return null;

    if (OBJECT_ID_PATTERN.test(key)) {
        const booking = await findBooking({ _id: key }, tenantId);
        if (booking) return booking;

        const report = await findReport({ _id: key }, tenantId);
        if (report?.bookingId) {
            const reportBooking = await findBooking({ bookingId: report.bookingId }, tenantId);
            if (reportBooking) return reportBooking;
        }
    }

    return findBooking({ bookingId: key }, tenantId);
}

/**
 * Loads the wallet accounts tied to a booking, freshly from the database.
 * A booking placed from a staff login belongs to (and debits) the staff's
 * parent account, so staff are replaced by their parent.
 */
async function resolveBookingAccounts(booking) {
    const refs = [
        { id: toKey(booking.subFranchiseeId), relation: "billed" },
        { id: toKey(booking.createdBy), relation: "placed" },
    ].filter((ref) => OBJECT_ID_PATTERN.test(ref.id));

    const accounts = [];
    const seen = new Set();

    for (const ref of refs) {
        let account = await User.findById(ref.id).select(ACCOUNT_SELECT).lean();
        if (account && String(account.role || "").toLowerCase() === "staff") {
            const parentId = toKey(account.parentUser);
            account = OBJECT_ID_PATTERN.test(parentId)
                ? await User.findById(parentId).select(ACCOUNT_SELECT).lean()
                : null;
        }
        if (!account) continue;

        const accountId = String(account._id);
        if (seen.has(accountId)) continue;
        seen.add(accountId);
        accounts.push({ account, relation: ref.relation });
    }

    return accounts;
}

const blocked = (statusCode, code, message, extra = {}) => ({
    allowed: false,
    statusCode,
    code,
    message,
    walletBalance: extra.walletBalance ?? null,
    franchiseeName: extra.franchiseeName ?? "",
    bookingId: extra.bookingId ?? "",
});

/**
 * Decides whether report content for the given booking/report identifiers may
 * be released. Every identifier must resolve to a booking, and every wallet tied
 * to each booking must be ₹0 or above.
 */
export async function evaluateReportWalletAccess(identifiers, { tenantId = null } = {}) {
    const list = Array.isArray(identifiers) ? identifiers : [identifiers];
    const keys = [...new Set(list.map(toKey).filter(Boolean))];

    if (keys.length === 0) {
        return blocked(
            400,
            REPORT_GUARD_CODES.UNVERIFIED,
            "Report download blocked: no booking reference was sent with this request, so the franchisee wallet balance could not be verified."
        );
    }

    const bookings = new Map();
    for (const key of keys) {
        const booking = await resolveBookingForReport(key, tenantId);
        if (!booking) {
            return blocked(
                403,
                REPORT_GUARD_CODES.UNVERIFIED,
                `Report download blocked: booking "${key}" could not be found, so the franchisee wallet balance could not be verified.`,
                { bookingId: key }
            );
        }
        bookings.set(String(booking._id), booking);
    }

    let primary = null;
    for (const booking of bookings.values()) {
        const accounts = await resolveBookingAccounts(booking);
        if (accounts.length === 0) {
            return blocked(
                403,
                REPORT_GUARD_CODES.UNVERIFIED,
                `Report download blocked: the franchisee account linked to booking ${booking.bookingId} could not be found, so its wallet balance could not be verified.`,
                { bookingId: booking.bookingId }
            );
        }

        for (const { account, relation } of accounts) {
            if (isAdminActor(account)) continue;

            const balance = walletOf(account);
            if (!primary) {
                primary = { account, balance, bookingId: booking.bookingId };
            }
            if (balance < 0) {
                const who = relation === "billed"
                    ? "the franchisee account this booking is billed to"
                    : "the franchisee account that placed this booking";
                return blocked(
                    403,
                    REPORT_GUARD_CODES.NEGATIVE_WALLET,
                    `Report download blocked: ${accountLabel(account)}, ${who} (booking ${booking.bookingId}), has a negative wallet balance of -${formatRupees(balance)}. Reports cannot be downloaded while the wallet is below ₹0. The report will download once the wallet is recharged to ₹0 or more.`,
                    {
                        walletBalance: balance,
                        franchiseeName: accountLabel(account),
                        bookingId: booking.bookingId,
                    }
                );
            }
        }
    }

    return {
        allowed: true,
        statusCode: 200,
        walletBalance: primary ? primary.balance : 0,
        franchiseeName: primary ? accountLabel(primary.account) : "",
        bookingId: primary?.bookingId || "",
    };
}

/**
 * Listing helper: applies the same rule to already-populated booking accounts,
 * so the sales list can show "Locked" without a query per row. The download
 * routes still run evaluateReportWalletAccess, which is the authority.
 *
 * @param {Array<{account: object|null, relation: "billed"|"placed"}>} entries
 */
export function summarizeBookingWallets(entries) {
    const accounts = entries.filter((e) => e.account && e.account._id && !isAdminActor(e.account));
    const blocking = accounts.find((e) => walletOf(e.account) < 0) || null;
    const primary = accounts[0] || null;
    return {
        canDownload: !blocking,
        primaryWalletBalance: primary ? walletOf(primary.account) : 0,
        block: blocking
            ? {
                franchiseeName: accountLabel(blocking.account),
                walletBalance: walletOf(blocking.account),
                relation: blocking.relation,
            }
            : null,
    };
}

/** Sends a refusal in the shape both ApiResponse readers and get-pdf readers expect. */
export function sendReportWalletBlocked(res, result) {
    const statusCode = result.statusCode || 403;
    const code = result.code || REPORT_GUARD_CODES.UNVERIFIED;
    return res.status(statusCode).json({
        statusCode,
        success: false,
        restricted: true,
        code,
        message: result.message,
        walletBalance: result.walletBalance ?? null,
        franchiseeName: result.franchiseeName || "",
        bookingId: result.bookingId || "",
        data: {
            allowed: false,
            code,
            walletBalance: result.walletBalance ?? null,
            franchiseeName: result.franchiseeName || "",
            bookingId: result.bookingId || "",
        },
    });
}

export const WALLET_CHECK_FAILED_MESSAGE =
    "Report download blocked: the franchisee wallet balance could not be verified right now. Please try again in a moment.";

/**
 * Route middleware: refuses report content to sales staff when any wallet tied
 * to the requested booking(s) is negative. Other users pass through unchanged.
 * Must run after verifyJWT.
 *
 * @param {(req) => Array<string>} getIdentifiers - booking/report identifiers from the request
 */
export const salesReportWalletGuard = (getIdentifiers) => async (req, res, next) => {
    if (!isSalesStaffUser(req.user)) return next();

    try {
        const tenantId = req.user.tenantId?._id || req.user.tenantId || null;
        const result = await evaluateReportWalletAccess(getIdentifiers(req), { tenantId });
        if (!result.allowed) {
            return sendReportWalletBlocked(res, result);
        }
        return next();
    } catch (error) {
        console.error("[reportDownloadGuard] wallet check failed:", error?.message);
        return sendReportWalletBlocked(res, {
            statusCode: 503,
            code: REPORT_GUARD_CODES.UNVERIFIED,
            message: WALLET_CHECK_FAILED_MESSAGE,
        });
    }
};
