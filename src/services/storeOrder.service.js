/** Store orders: price and stock come from the product, and a cancelled order gives both back. */
import mongoose from "mongoose";
import { orders } from "../models/order.model.js";
import { Product } from "../models/product.model.js";
import { User } from "../models/user.model.js";
import { Ledger } from "../models/ledger.model.js";
import { ApiError } from "../utils/apiError.js";
import { isAdminActor } from "./bookingFinance.service.js";
import { assertWalletCovers } from "./bookingMoney.service.js";

const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;

const inTransaction = async (work) => {
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => { result = await work(session); });
        return result;
    } finally {
        await session.endSession();
    }
};

const moveWallet = async ({ user, amount, description, session }) => {
    user.bookingWallet = roundMoney(Number(user.bookingWallet || 0) + amount);
    await user.save({ session });
    await new Ledger({
        userId: user._id,
        username: user.username,
        role: user.role,
        amount: Math.abs(amount),
        type: amount > 0 ? "credit" : "debit",
        transactionId: `#OD${Date.now()}${Math.floor(Math.random() * 1000)}`,
        description,
        remarks: "Store Order",
        balanceAfterTransaction: user.bookingWallet,
    }).save({ session });
};

/** Checks stock and balance first, then takes both and saves the order, or does nothing. */
export const placeStoreOrder = ({ buyerId, tenantId, order }) => inTransaction(async (session) => {
    const wanted = new Map();
    for (const line of Array.isArray(order.products) ? order.products : []) {
        const id = String(line?.id || "");
        const quantity = Number(line?.quantity || 1);
        if (!mongoose.isValidObjectId(id) || !Number.isInteger(quantity) || quantity < 1) {
            throw new ApiError(400, `Invalid product or quantity: ${line?.title || id}`);
        }
        wanted.set(id, { line, quantity: quantity + (wanted.get(id)?.quantity || 0) });
    }
    if (wanted.size === 0) throw new ApiError(400, "Order has no products");

    const buyer = await User.findById(buyerId).session(session);
    if (!buyer) throw new ApiError(404, "Buyer not found");

    let subtotal = 0;
    let tax = 0;
    const products = [];
    for (const [id, { line, quantity }] of wanted) {
        const product = await Product.findOneAndUpdate(
            { _id: id, tenantId, stock: { $gte: quantity } },
            { $inc: { stock: -quantity } },
            { new: true, session }
        );
        if (!product) throw new ApiError(400, `Insufficient stock for: ${line.title || id}`);
        // discountPrice is the amount taken off, as on the product pages.
        const price = Number(product.price || 0) - Number(product.discountPrice || 0);
        subtotal += price * quantity;
        tax += price * quantity * (Number(product.taxrate || 0) / 100);
        products.push({ ...line, productId: product._id, price, quantity, taxrate: product.taxrate });
    }

    const total = roundMoney(subtotal + tax);
    const [saved] = await orders.create([{
        ...order,
        products,
        tax: roundMoney(tax),
        total,
        tenantId,
        createdBy: buyerId,
        orderStatus: "pending",
    }], { session });

    if (!isAdminActor(buyer)) assertWalletCovers(buyer, total);
    await moveWallet({ user: buyer, amount: -total, description: `Store order ${saved.invoiceId || saved._id}`, session });
    return saved;
});

/** Cancels once: money back to the buyer's wallet and the items back to stock. */
export const cancelStoreOrder = ({ orderId, tenantId, buyerId, message, changes = {} }) => inTransaction(async (session) => {
    const order = mongoose.isValidObjectId(orderId)
        ? await orders.findOne({ _id: orderId, tenantId, ...(buyerId ? { createdBy: buyerId } : {}) }).session(session)
        : null;
    if (!order) throw new ApiError(404, "Order not found or access denied");
    if (order.orderStatus === "cancelled") throw new ApiError(400, "Order is already cancelled");
    if (buyerId && order.orderStatus !== "pending") throw new ApiError(400, "Only a pending order can be cancelled");

    for (const line of order.products || []) {
        // Orders placed before productId was saved cannot be put back to stock by themselves.
        if (line.productId) {
            await Product.updateOne({ _id: line.productId, tenantId }, { $inc: { stock: Number(line.quantity || 0) } }, { session });
        }
    }
    const buyer = await User.findById(order.createdBy).session(session);
    if (buyer && Number(order.total) > 0) {
        await moveWallet({ user: buyer, amount: roundMoney(order.total), description: `Store order cancelled ${order.invoiceId || order._id}`, session });
    }
    Object.assign(order, changes, { orderStatus: "cancelled" });
    if (message !== undefined) order.message = message;
    await order.save({ session });
    return order;
});
