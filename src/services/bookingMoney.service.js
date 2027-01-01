/**
 * Money side of a booking: price, added tests, and refund.
 *
 * The amount always comes from the prices set for the paying account, never from the
 * browser. The ledger is the record of what was charged, so a refund undoes exactly the
 * rows of that booking and a second refund finds nothing left to undo.
 */
import crypto from "crypto";
import mongoose from "mongoose";
import { User } from "../models/user.model.js";
import { Ledger } from "../models/ledger.model.js";
import { Target } from "../models/target.model.js";
import { testSchema } from "../models/newTest.model.js";
import { addPannel } from "../models/AddPannel.model.js";
import { Package } from "../models/addPackage.model.js";
import { acceptedBarcode } from "../models/samples.model.js";
import { ApiError } from "../utils/apiError.js";
import { isAdminActor } from "./bookingFinance.service.js";

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;
const newTransactionId = (prefix) => `#${prefix}${Date.now()}${Math.floor(Math.random() * 1000)}`;
const itemName = (item) => item.Name || item.name || item.packageName || "Unknown Test";

/** Test, panel and package ids of a booking: the chosen list plus every id in its sample rows. */
export function collectBookedItemIds(testIds, tableData) {
    const fromRows = (Array.isArray(tableData) ? tableData : []).flatMap((row) => (Array.isArray(row?.ids) ? row.ids : []));
    return [...new Set(
        [...(Array.isArray(testIds) ? testIds : []), ...fromRows]
            .map((entry) => String(entry?.id || entry?._id || entry || ""))
            .filter((id) => mongoose.isValidObjectId(id))
    )];
}

export async function loadCatalogItem(id, session) {
    return await testSchema.findById(id).session(session).lean()
        || await addPannel.findById(id).session(session).lean()
        || await Package.findById(id).session(session).lean();
}

export function assignedPriceOf(item, userId) {
    const key = String(userId || "");
    const price = (Array.isArray(item?.assignedPrices) ? item.assignedPrices : [])
        .find((entry) => String(entry?.userId || "").trim() === key)?.price;
    return price === undefined || price === null ? undefined : Number(price);
}

/** Prices of the items for the paying account. Throws when an item or its price is missing. */
export async function priceItemsForPayer(itemIds, payer, session) {
    const lines = [];
    for (const id of itemIds) {
        const item = await loadCatalogItem(id, session);
        if (!item) throw new ApiError(404, `Test/Package with ID ${id} not found`);
        const price = assignedPriceOf(item, payer._id);
        if (!Number.isFinite(price)) {
            throw new ApiError(403, `No assigned price found for user ${payer.username} on ${itemName(item)}`);
        }
        lines.push({ item, price });
    }
    return { lines, total: roundMoney(lines.reduce((sum, line) => sum + line.price, 0)) };
}

/** Throws 402 when the wallet and its overdraft cannot cover the amount. */
export function assertWalletCovers(payer, amount) {
    const wallet = Number(payer.bookingWallet || 0);
    const shortBy = amount - wallet;
    if (shortBy <= 0) return;
    const limit = payer.overdraftAllowed ? Number(payer.overdraftLimit || 0) : 0;
    if (shortBy > limit) {
        throw new ApiError(402, `Insufficient balance for ${payer.username}. Wallet: ₹${wallet.toFixed(2)}${limit ? `, overdraft limit: ₹${limit.toFixed(2)}` : ""}, needed: ₹${amount.toFixed(2)}. Please recharge wallet.`);
    }
}

/** The non-admin account that pays for a booking, or null when it is the lab's own booking. */
export async function findBookingPayer(booking, session) {
    const debit = await Ledger.find({ caseId: booking._id, type: "debit", description: { $regex: "^Booking for " } })
        .sort({ createdAt: 1 }).session(session).lean();
    const candidates = [...debit.map((row) => row.userId), booking.subFranchiseeId, booking.createdBy].filter(Boolean);
    for (const id of candidates) {
        const account = await User.findById(id).session(session);
        if (account && !isAdminActor(account)) return account;
    }
    return null;
}

const addToTarget = async ({ franchisee, tenantId, month, amount, booking, description, session }) => {
    const target = await Target.findOne({ franchiseeId: franchisee._id, month, tenantId }).session(session);
    if (!target) return;
    target.achieved = Math.max(0, Number(target.achieved || 0) + amount);
    target.history.push({ amount, bookingId: booking._id, description });
    target.status = target.achieved >= target.amount ? "achieved" : "pending";
    target.lastUpdated = new Date();
    await target.save({ session });
};

/**
 * Charges the payer for tests added to an existing booking and pays the commission of the
 * accounts above it. Returns the amount charged.
 */
export async function chargeAddedItems({ booking, payer, itemIds, tenantId, sampleBarcodeId, patientName, session }) {
    const { lines, total } = await priceItemsForPayer(itemIds, payer, session);
    assertWalletCovers(payer, total);

    const transactionId = newTransactionId("CR");
    const parents = new Map();
    const loadParent = async (id) => {
        const key = String(id);
        if (!parents.has(key)) parents.set(key, await User.findById(id).session(session));
        return parents.get(key);
    };

    for (const { item, price } of lines) {
        let childPrice = price;
        let childName = payer.username;
        let parentId = payer.createdBy || payer.parentUser;
        for (let level = 0; parentId && level < 10; level += 1) {
            const parent = await loadParent(parentId);
            if (!parent) break;
            const parentPrice = assignedPriceOf(item, parent._id);
            if (Number.isFinite(parentPrice)) {
                const commission = roundMoney(childPrice - parentPrice);
                if (commission > 0) {
                    parent.bookingWallet = roundMoney(Number(parent.bookingWallet || 0) + commission);
                    await parent.save({ session });
                    await new Ledger({
                        userId: parent._id,
                        username: parent.username,
                        amount: commission,
                        type: "credit",
                        transactionId,
                        description: `${booking.bookingId}`,
                        balanceAfterTransaction: parent.bookingWallet,
                        receivedFrom: childName,
                        myAmount: childPrice,
                        testDetails: [{ testName: itemName(item), testPrice: childPrice, commissionAmount: commission }],
                        patientName,
                        sampleBarcodeId,
                        caseId: booking._id,
                    }).save({ session });
                }
                childPrice = parentPrice;
                childName = parent.username;
            }
            parentId = parent.createdBy || parent.parentUser;
        }
    }

    payer.bookingWallet = roundMoney(Number(payer.bookingWallet || 0) - total);
    await payer.save({ session });
    await new Ledger({
        userId: payer._id,
        username: payer.username,
        amount: total,
        type: "debit",
        transactionId,
        description: `Booking for ${booking.bookingId}`,
        balanceAfterTransaction: payer.bookingWallet,
        testDetails: lines.map(({ item, price }) => ({ testName: itemName(item), testPrice: price })),
        patientName,
        sampleBarcodeId,
        caseId: booking._id,
    }).save({ session });
    await addToTarget({
        franchisee: payer,
        tenantId,
        month: new Date(booking.createdAt || Date.now()).toISOString().slice(0, 7),
        amount: total,
        booking,
        description: `Tests added (${booking.bookingId})`,
        session,
    });
    return total;
}

/** Ledger rows of a booking. Rows written for added tests before 2027 had no caseId. */
async function findBookingLedgerRows(booking, session) {
    const id = escapeRegex(booking.bookingId);
    return Ledger.find({
        $or: [
            { caseId: booking._id },
            {
                caseId: { $exists: false },
                createdAt: { $gte: new Date(new Date(booking.createdAt || 0).getTime() - 60 * 1000) },
                description: { $regex: `^(Booking for )?${id}( \\(Overdraft used: .*\\))?$` },
            },
        ],
    }).sort({ createdAt: 1 }).session(session).lean();
}

/** Undoes everything a booking did to the wallets: the charge and every commission. */
async function reverseBookingMoney({ booking, tenantId, reason, session }) {
    const rows = await findBookingLedgerRows(booking, session);
    const transactionId = newTransactionId("CNL");
    const sampleBarcodeId = (booking.tableData || []).map((row) => row.barcodeId || row.confirmBarcodeId).filter(Boolean);
    const common = { transactionId, patientName: booking.patientName, sampleBarcodeId, caseId: booking._id };

    const perAccount = new Map();
    for (const row of rows) {
        const key = String(row.userId);
        const sums = perAccount.get(key) || { paid: 0, received: 0, bookOnly: 0, testDetails: [] };
        const amount = Number(row.amount || 0);
        // The lab's own booking writes a debit row without moving a wallet; it has no balance.
        const movedWallet = row.balanceAfterTransaction !== undefined && row.balanceAfterTransaction !== null;
        if (!movedWallet) sums.bookOnly += row.type === "debit" ? amount : -amount;
        else if (row.type === "debit") sums.paid += amount;
        else sums.received += amount;
        if (row.type === "debit") sums.testDetails.push(...(row.testDetails || []));
        perAccount.set(key, sums);
    }

    // Very old bookings may have no ledger row at all: return the booking total.
    if (rows.length === 0) {
        const payer = await findBookingPayer(booking, session);
        if (payer) perAccount.set(String(payer._id), { paid: Number(booking.total || 0), received: 0, bookOnly: 0, testDetails: [] });
    }

    let refunded = 0;
    for (const [userId, sums] of perAccount) {
        const account = await User.findById(userId).session(session);
        if (!account) continue;
        const accountIsAdmin = isAdminActor(account);
        // Old rows of a franchisee always moved the wallet, even if the balance was not written.
        const net = roundMoney(sums.paid - sums.received + (accountIsAdmin ? 0 : sums.bookOnly));
        const testDetails = sums.testDetails.map(({ testName, testPrice, commissionAmount }) => ({ testName, testPrice, commissionAmount }));

        if (net !== 0) {
            account.bookingWallet = roundMoney(Number(account.bookingWallet || 0) + net);
            await account.save({ session });
            await new Ledger({
                ...common,
                userId: account._id,
                username: account.username,
                role: account.role,
                amount: Math.abs(net),
                type: net > 0 ? "credit" : "debit",
                description: net > 0
                    ? `Booking cancellation refund for ${booking.bookingId} (${reason})`
                    : `Commission reversal for cancelled booking ${booking.bookingId}`,
                balanceAfterTransaction: account.bookingWallet,
                testDetails,
            }).save({ session });
            if (net > 0) {
                refunded += net;
                await addToTarget({
                    franchisee: account,
                    tenantId,
                    month: new Date(booking.createdAt || Date.now()).toISOString().slice(0, 7),
                    amount: -net,
                    booking,
                    description: `Booking cancelled refund (${booking.bookingId})`,
                    session,
                });
            }
        }
        if (accountIsAdmin && roundMoney(sums.bookOnly) > 0) {
            await new Ledger({
                ...common,
                userId: account._id,
                username: account.username,
                role: account.role,
                amount: roundMoney(sums.bookOnly),
                type: "credit",
                description: `Admin booking cancellation reversal for ${booking.bookingId} (${reason})`,
            }).save({ session });
        }
    }
    return roundMoney(refunded);
}

/**
 * Cancels a booking and returns the money, in the caller's transaction.
 * `booking` must be a document loaded in the same session.
 */
export async function cancelBookingWithRefund({ booking, actor, tenantId, reason, requestId, session }) {
    if (/^cancell?ed$/i.test(String(booking.status || "").trim())) {
        throw new ApiError(400, "Booking is already cancelled");
    }
    if (booking.isreportready) {
        throw new ApiError(400, "Booking cannot be cancelled because report has already been processed");
    }

    const refunded = await reverseBookingMoney({ booking, tenantId, reason, session });
    await acceptedBarcode.deleteMany({ tenantId, bookingId: booking.bookingId }, { session });

    const cancelledAt = new Date();
    if (!booking.statusHistory) booking.statusHistory = [];
    booking.statusHistory.push({
        previousStatus: booking.status,
        newStatus: "cancelled",
        reason,
        changedBy: actor._id,
        changedByRole: actor.role,
        changedAt: cancelledAt,
        requestId: requestId || crypto.randomUUID(),
    });
    booking.status = "cancelled";
    booking.cancelledAt = cancelledAt;
    booking.cancelledBy = actor._id;
    booking.cancellationReason = reason;
    await booking.save({ session });
    return { refunded };
}
