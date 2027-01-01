/**
 * Money added to, sent from or taken out of a wallet. Bookings, commissions and store
 * orders are not part of it; they are on the ledger pages.
 */
import mongoose from "mongoose";
import { Ledger } from "../models/ledger.model.js";
import { User } from "../models/user.model.js";

// Every wallet transfer is written with one of these descriptions. The remark can be free text.
const WALLET_ROW = /^(Transferred to|Received from|Amount (assigned|received|transferred)|Self Amount|Payment (to|received)|Wallet Top-up|Withdrawal|Payout)/i;
const ACCOUNT_ID = /\b(?:ID: )?([a-f\d]{24})\b/i;

export async function getWalletHistory({ userId, from, to, type, limit = 200 }) {
    const filter = {
        userId: new mongoose.Types.ObjectId(String(userId)),
        createdAt: { $gte: from, $lt: to },
        description: WALLET_ROW,
    };
    if (["credit", "debit"].includes(type)) filter.type = type;
    return withAccountNames(await Ledger.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit).lean());
}

/** Older descriptions hold the other account's id: show its name instead. */
export async function withAccountNames(rows) {
    const ids = [...new Set(rows.map((row) => row.description?.match(ACCOUNT_ID)?.[1]).filter(Boolean))];
    const accounts = ids.length ? await User.find({ _id: { $in: ids } }).select("fullName username").lean() : [];
    const names = new Map(accounts.map((account) => [String(account._id), account.fullName || account.username]));
    return rows.map((row) => ({
        ...row,
        description: row.description?.replace(ACCOUNT_ID, (text, id) => names.get(id.toLowerCase()) || text),
    }));
}
