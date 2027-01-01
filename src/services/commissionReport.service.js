/**
 * Commission of a portal, read from its wallet ledger.
 *
 * A commission is a credit row written for a booking: the description is the booking
 * id, `receivedFrom` names the account that was charged, and there is no remark.
 * When the booking is cancelled, a "Commission reversal ..." debit row takes it back.
 */
import mongoose from "mongoose";
import { Ledger } from "../models/ledger.model.js";
import { roundMoney } from "./bookingMoney.service.js";

const TIME_ZONE = "+05:30";
const DAY_MS = 24 * 60 * 60 * 1000;
const REVERSAL_PREFIX = "Commission reversal for cancelled booking ";
const REVERSAL = new RegExp(`^${REVERSAL_PREFIX}`);
const NOT_COMMISSION = /refund|reversal|payment|withdraw|payout|top-up/i;

const commissionRow = {
    type: "credit",
    receivedFrom: { $type: "string", $ne: "" },
    remarks: { $in: [null, ""] },
    description: { $type: "string", $not: NOT_COMMISSION },
};
const reversalRow = { type: "debit", description: REVERSAL };

/** Start of the day in India for "YYYY-MM-DD"; null when it is not a real date. */
export function startOfDay(text) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(text || ""))) return null;
    const date = new Date(`${text}T00:00:00${TIME_ZONE}`);
    return Number.isNaN(date.getTime()) ? null : date;
}

/** Today in India as "YYYY-MM-DD". */
export const todayText = (now = new Date()) => new Date(now.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

export const addDays = (date, days) => new Date(date.getTime() + days * DAY_MS);

const accountMatch = (userId) => ({ userId: new mongoose.Types.ObjectId(String(userId)) });
const bookingIdOf = (row) => String(row.description || "").replace(REVERSAL_PREFIX, "").trim();

/** Commission earned less commission taken back: today, this month and in total. */
export async function getCommissionTotals(userId) {
    const today = startOfDay(todayText());
    const month = startOfDay(`${todayText().slice(0, 7)}-01`);
    const signed = { $cond: [{ $eq: ["$type", "credit"] }, "$amount", { $multiply: ["$amount", -1] }] };
    const since = (date) => ({ $sum: { $cond: [{ $gte: ["$createdAt", date] }, signed, 0] } });
    const [totals] = await Ledger.aggregate([
        { $match: { ...accountMatch(userId), $or: [commissionRow, reversalRow] } },
        { $group: { _id: null, today: since(today), month: since(month), total: { $sum: signed } } },
    ]);
    return {
        today: roundMoney(totals?.today || 0),
        month: roundMoney(totals?.month || 0),
        total: roundMoney(totals?.total || 0),
    };
}

/** One line per booking made in the period, newest first. A cancelled booking earns 0. */
export async function listCommissionByBooking({ userId, from, to }) {
    const rows = await Ledger.find({ ...accountMatch(userId), ...commissionRow, createdAt: { $gte: from, $lt: to } })
        .select("description amount receivedFrom testDetails patientName createdAt")
        .sort({ createdAt: 1, _id: 1 })
        .lean();

    const bookings = new Map();
    for (const row of rows) {
        const bookingId = bookingIdOf(row);
        const line = bookings.get(bookingId) || {
            bookingId,
            date: row.createdAt,
            patientName: row.patientName || "",
            bookedBy: row.receivedFrom,
            bookingAmount: 0,
            commission: 0,
            tests: [],
            cancelled: false,
        };
        for (const test of row.testDetails || []) {
            line.bookingAmount += Number(test.testPrice || 0);
            if (test.testName) line.tests.push(test.testName);
        }
        line.commission += Number(row.amount || 0);
        bookings.set(bookingId, line);
    }

    const ids = [...bookings.keys()];
    const reversals = ids.length
        ? await Ledger.find({
            ...accountMatch(userId),
            type: "debit",
            description: { $in: ids.map((id) => `${REVERSAL_PREFIX}${id}`) },
        }).select("description").lean()
        : [];
    for (const row of reversals) bookings.get(bookingIdOf(row)).cancelled = true;

    return [...bookings.values()].reverse().map((line) => ({
        ...line,
        bookingAmount: roundMoney(line.bookingAmount),
        myAmount: roundMoney(line.bookingAmount - line.commission),
        commission: line.cancelled ? 0 : roundMoney(line.commission),
    }));
}

/** Every commission entry of one month ("YYYY-MM") in order, with the running total. */
export async function getCommissionLedger({ userId, month }) {
    const from = startOfDay(`${month}-01`);
    if (!from) return null;
    const [year, monthNumber] = month.split("-").map(Number);
    const next = monthNumber === 12 ? `${year + 1}-01` : `${year}-${String(monthNumber + 1).padStart(2, "0")}`;
    const rows = await Ledger.find({
        ...accountMatch(userId),
        createdAt: { $gte: from, $lt: startOfDay(`${next}-01`) },
        $or: [commissionRow, reversalRow],
    })
        .select("description amount type receivedFrom testDetails patientName createdAt")
        .sort({ createdAt: 1, _id: 1 })
        .lean();

    let earned = 0;
    let reversed = 0;
    const entries = rows.map((row) => {
        const amount = Number(row.amount || 0);
        const isReversal = row.type === "debit";
        if (isReversal) reversed += amount;
        else earned += amount;
        return {
            date: row.createdAt,
            bookingId: bookingIdOf(row),
            patientName: row.patientName || "",
            tests: (row.testDetails || []).map((test) => test.testName).filter(Boolean),
            earned: isReversal ? 0 : roundMoney(amount),
            reversed: isReversal ? roundMoney(amount) : 0,
            total: roundMoney(earned - reversed),
        };
    });
    return { entries, earned: roundMoney(earned), reversed: roundMoney(reversed), net: roundMoney(earned - reversed) };
}
