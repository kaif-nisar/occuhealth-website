import { orders } from "../models/order.model.js";
import { User } from "../models/user.model.js";
import { Conversation } from "../models/message.model.js";
import { isAdminActor } from "../services/bookingFinance.service.js";
import { cancelStoreOrder, placeStoreOrder } from "../services/storeOrder.service.js";

const saveInvoiceOrder = async (req, res) => {
    try {
        const {
            invoiceId,
            date,
            products,
            address,
            message
        } = req.body;

        const tenantId = req.user?.tenantId._id;
        const userId = req.user.role === 'staff' ? req.user.parentUser : req.user._id;
        const conversationmessage = `New Order from 'franchisee: ${req.user.username}'`;

        const savedOrder = await placeStoreOrder({
            buyerId: userId,
            tenantId,
            order: { invoiceId, date, products, address, message }
        });

        // Find if a conversation already exists
        let conversation = await Conversation.findOne({
            tenantId: tenantId,
            createdBy: userId,
            relatedto: "order"
        });

        if (!conversation) {
            // Create a new conversation if none exists
            conversation = new Conversation({
                senderId: userId,
                receiverId: req.user.createdBy._id,
                bookingId: savedOrder._id.toString(),
                tenantId: tenantId,
                createdBy: userId,
                relatedto: "order",
                messages: [{
                    senderId: userId,
                    message: conversationmessage,  // The message is added as a string
                    adminwatched: false,
                    franchiseewatched: true,
                    timestamp: new Date(),
                }],
                lastMessage: {
                    message: conversationmessage,  // The lastMessage is also added as a string
                    adminwatched: false,
                    franchiseewatched: true,
                    timestamp: new Date(),
                },
            });
        } else {
            // Add the new message to existing conversation
            const newMessage = {
                senderId: userId,
                message: conversationmessage,  // Ensure the message is a string
                adminwatched: false,
                franchiseewatched: true,
                timestamp: new Date(),
            };

            conversation.messages.push(newMessage);

            conversation.lastMessage = {
                message: conversationmessage,  // Ensure lastMessage is a string
                adminwatched: false,
                franchiseewatched: true,
                timestamp: new Date(),
            };
        }

        // Save the conversation to the database
        await conversation.save();

        // अगर staff का parentUser है तो उसे भी notify करें
        if (req.user.role === 'staff') {
            await User.findByIdAndUpdate(req.user._id, {
                $push: {
                    activities: {
                        activityType: "other",
                        details: {
                            staffId: req.user._id,
                            staffName: req.user.fullName,
                            action: "staff created a new order",
                            orderId: savedOrder._id,
                            order: `Staff ${req.user.fullName} created a new order with amount ${savedOrder.total}`
                        },
                        reference: {
                            model: "Order",
                            id: savedOrder._id
                        },
                        timestamp: new Date()
                    }
                }
            });
        }

        res.status(201).json({
            success: true,
            message: "Order Created successfully",
            data: savedOrder
        });
    } catch (error) {
        console.error("Error saving order:", error.message);
        res.status(error.statusCode || 500).json({
            success: false,
            message: error.statusCode ? error.message : "Failed to save order",
            error: error.message
        });
    }
};

const fetchAllOrders = async (req, res) => {
    try {
        const tenantId = req.user?.tenantId?._id;

        if (!tenantId) {
            return res.status(400).json({
                success: false,
                message: "Tenant ID not found in user object",
            });
        }

        const allOrders = await orders.find({ tenantId }).sort({ createdAt: -1 });

        res.status(200).json({
            success: true,
            message: "Orders fetched successfully",
            data: allOrders,
        });
    } catch (error) {
        console.error("Error fetching orders:", error.message);
        res.status(500).json({
            success: false,
            message: "Failed to fetch orders",
            error: error.message,
        });
    }
};

const cancelOrder = async (req, res) => {
    try {
        const orderId = req.params.id;
        const tenantId = req.user?.tenantId?._id;
        const { message } = req.body;

        // The lab can cancel any order of the lab, a portal only its own pending order
        const buyerId = isAdminActor(req.user)
            ? null
            : (req.user.role === 'staff' ? req.user.parentUser : req.user._id);
        const order = await cancelStoreOrder({ orderId, tenantId, buyerId, message: message || "" });

         // अगर staff का parentUser है तो उसे भी notify करें
                if (req.user.role === 'staff') {
                    await User.findByIdAndUpdate(req.user._id, {
                        $push: {
                            activities: {
                                activityType: "other",
                                details: {
                                    staffId: req.user._id,
                                    staffName: req.user.fullName,
                                    action: "staff cancelled an order",
                                    orderId: order._id,
                                    order: `Staff ${req.user.fullName} cancelled an order with amount ${order.total}`
                                },
                                reference: {
                                    model: "Order",
                                    id: order._id
                                },
                                timestamp: new Date()
                            }
                        }
                    });
                }

        return res.status(200).json({
            success: true,
            message: "Order cancelled and amount refunded",
            data: order
        });
    } catch (error) {
        console.error("Cancel Order Error:", error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.statusCode ? error.message : "Failed to cancel order",
            error: error.message
        });
    }
};

// controllers/order.controller.js

const fetchUserOrders = async (req, res) => {
    try {
        let userId;
        if (req.user.role === 'staff') {
            userId = req.user.parentUser
        } else {
            userId = req.user._id
        }
        const tenantId = req.user.tenantId._id; // JWT middleware se milta hai

        const ordersdoc = await orders.find({
            createdBy: userId,
            tenantId: tenantId
        }).sort({ createdAt: -1 });

        res.status(200).json({
            success: true,
            message: "User orders fetched successfully",
            data: ordersdoc
        });

    } catch (error) {
        console.error("Error fetching user orders:", error.message);
        res.status(500).json({
            success: false,
            message: "Failed to fetch orders",
            error: error.message
        });
    }
};

export {
    saveInvoiceOrder,
    fetchAllOrders,
    cancelOrder,
    fetchUserOrders
}