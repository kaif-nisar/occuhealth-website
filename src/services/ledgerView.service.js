/**
 * Readable details for the rows of the Track Ledger page: the franchise's login
 * username, the booking and the names of its tests.
 */
import { Ledger } from "../models/ledger.model.js";
import { User } from "../models/user.model.js";
import { newBooking } from "../models/NewBooking.model.js";
import { testSchema } from "../models/newTest.model.js";
import { addPannel } from "../models/AddPannel.model.js";
import { Package } from "../models/addPackage.model.js";
import { isAdminActor } from "./bookingFinance.service.js";
import { withAccountNames } from "./walletHistory.service.js";

// "Booking for 1001", "Booking for 1001 (Overdraft used: ...)", or just "1001" on a commission.
const BOOKING_ROW = /^(?:Booking for )?(\S+)(?: \(Overdraft used: .*\))?$/;

const unique = (values) => [...new Set(values.filter(Boolean).map(String))];
const namesIn = (list) => unique((list || []).map((entry) => entry?.testName)).filter((name) => name !== "Unknown Test");
const idsIn = (booking) => unique((booking?.tableData || []).flatMap((row) => row.ids || []).map((entry) => entry?.id));

/** Older rows were saved without a link to their booking: find it by the number in the description. */
async function linkBookings(rows) {
    const numberOf = (row) => (row.caseId ? null : String(row.description || "").match(BOOKING_ROW)?.[1]);
    const numbers = unique(rows.map(numberOf));
    const bookings = numbers.length ? await newBooking.find({ bookingId: { $in: numbers } }).lean() : [];
    const byNumber = new Map(bookings.map((booking) => [booking.bookingId, booking]));
    return rows.map((row) => ({ ...row, caseId: row.caseId || byNumber.get(numberOf(row)) || null }));
}

async function loadCatalogNames(ids) {
    if (!ids.length) return new Map();
    const inIds = { _id: { $in: ids } };
    const [tests, panels, packages] = await Promise.all([
        testSchema.find(inIds).select("Name").lean(),
        addPannel.find(inIds).select("name").lean(),
        Package.find(inIds).select("packageName").lean(),
    ]);
    return new Map([...tests, ...panels, ...packages].map((item) => [String(item._id), item.Name || item.name || item.packageName]));
}

/**
 * Login username per row. A franchise's own ledger shows that franchise. The lab's own
 * ledger shows the franchise on the other side: who booked, or who got or sent the money.
 */
async function franchiseUsernames(rows, accountId) {
    const account = await User.findById(accountId).select("username role").lean();
    const own = account?.username || "";
    if (!account || !isAdminActor(account)) return rows.map(() => own);

    const walletRows = rows.filter((row) => !row.caseId && row.transactionId);
    const otherSides = walletRows.length
        ? await Ledger.find({ transactionId: { $in: unique(walletRows.map((row) => row.transactionId)) }, userId: { $ne: account._id } })
            .select("transactionId userId").lean()
        : [];
    const otherSideOf = new Map(otherSides.map((row) => [row.transactionId, row.userId]));
    const bookedBy = (booking) => [booking?.subFranchiseeId, booking?.createdBy].filter(Boolean);
    const candidates = rows.map((row) => (row.caseId ? bookedBy(row.caseId) : [otherSideOf.get(row.transactionId)]).filter(Boolean).map(String));
    const users = await User.find({ _id: { $in: unique(candidates.flat()) } }).select("username role").lean();
    const franchises = new Map(users.filter((user) => !isAdminActor(user)).map((user) => [String(user._id), user.username]));
    return candidates.map((ids) => franchises.get(ids.find((id) => franchises.has(id))) || own);
}

/** Adds `franchisee`, `testNames` and the linked booking (`caseId`) to lean, populated ledger rows. */
export async function describeLedgerRows(ledgerRows, accountId) {
    const rows = await withAccountNames(await linkBookings(ledgerRows));
    const usernames = await franchiseUsernames(rows, accountId);
    const saved = rows.map((row) => {
        const own = namesIn(row.testDetails);
        return own.length ? own : namesIn(row.caseId?.tableData);
    });
    const catalog = await loadCatalogNames(unique(rows.flatMap((row, i) => (saved[i].length ? [] : idsIn(row.caseId)))));
    return rows.map((row, i) => ({
        ...row,
        franchisee: usernames[i],
        testNames: saved[i].length ? saved[i] : unique(idsIn(row.caseId).map((id) => catalog.get(id))),
    }));
}
