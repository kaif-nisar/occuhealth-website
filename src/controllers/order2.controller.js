import mongoose from "mongoose";
import { orders } from "../models/order.model.js";
import { cancelStoreOrder } from "../services/storeOrder.service.js";

// The lab updates the delivery status of an order. The route allows only the lab team.
const updateOrder = async (req, res) => {
    try {
        const orderId = req.params.id;
        if (!mongoose.Types.ObjectId.isValid(orderId)) {
            return res.status(400).json({ success: false, message: "Invalid Order ID" });
        }

        const { orderStatus, courierName, trackingId } = req.body;
        const tenantId = req.user?.tenantId?._id || req.user?.tenantId;
        const order = await orders.findOne({ _id: orderId, tenantId });
        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found" });
        }

        const changes = {
            ...(courierName !== undefined ? { courierName } : {}),
            ...(trackingId !== undefined ? { trackingId } : {}),
        };

        if (orderStatus === "cancelled" && order.orderStatus !== "cancelled") {
            const cancelled = await cancelStoreOrder({ orderId, tenantId, changes });
            return res.status(200).json({ success: true, message: "Order cancelled and amount refunded", data: cancelled });
        }
        if (order.orderStatus === "cancelled" && orderStatus && orderStatus !== "cancelled") {
            return res.status(400).json({ success: false, message: "Order is cancelled and refunded. It cannot be opened again." });
        }

        Object.assign(order, changes, orderStatus ? { orderStatus } : {});
        await order.save();
        return res.status(200).json({ success: true, message: "Order updated successfully", data: order });
    } catch (error) {
        console.error("Update order error:", error.message);
        return res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
};

export { updateOrder };
