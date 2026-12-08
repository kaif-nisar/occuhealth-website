import { newBooking } from "../../models/NewBooking.model.js";
import { reports } from "../../models/reportData.model.js";
import { bookedTestsresult } from "../../models/Testvalues.model.js";
import { customization } from "../../models/printsetting.model.js";
import { invoices } from "../../models/invoicepdf.model.js";
import { acceptedBarcode } from "../../models/samples.model.js";
import { Conversation } from "../../models/message.model.js";
import { NotificationDelivery } from "../../models/notificationDelivery.model.js";
import { Notification } from "../../models/notification.model.js";
import { lisdata } from "../../models/lismodel.js";

/*
 * Registry of every collection that stores data belonging to a booking.
 * The booking (testbookings) is the parent; everything else is found through
 * the booking's `bookingId` string or its `_id`.
 */

export const ATTACHMENT_FORMAT = "bookingAttachments";

export const CATEGORY_DEFINITIONS = Object.freeze([
    {
        key: "bookings",
        label: "Bookings (complete delete)",
        description: "Deletes the booking itself. When selected, ALL related data below is always deleted too, so nothing is left behind.",
    },
    {
        key: "results",
        label: "Results",
        description: "Saved report data (results) and entered test values.",
    },
    {
        key: "pdf",
        label: "PDF & customization",
        description: "PDF customization / saved report HTML, booking attachments (and their files on Cloudinary) and invoices.",
    },
    {
        key: "samples",
        label: "Samples & barcodes",
        description: "Accepted sample / barcode records.",
    },
    {
        key: "communication",
        label: "Chats & notifications",
        description: "Booking chats, WhatsApp / e-mail delivery logs and in-app notifications of the booking.",
    },
    {
        key: "lis",
        label: "LIS machine data",
        description: "Raw results received from lab machines for the booking's barcodes (only when no other booking uses that barcode).",
    },
    {
        key: "orphans",
        label: "Leftover (orphan) records",
        description: "Records of the selected categories whose booking no longer exists. Same age rules apply (2 months, or 12 months when documented).",
    },
]);

export const CATEGORY_KEYS = Object.freeze(CATEGORY_DEFINITIONS.map((category) => category.key));
export const DATA_CATEGORY_KEYS = Object.freeze(["results", "pdf", "samples", "communication", "lis"]);

/** Selecting "bookings" always implies every data category, so no orphans can be created. */
export function expandCategories(input = []) {
    const requested = new Set((Array.isArray(input) ? input : []).filter((key) => CATEGORY_KEYS.includes(key)));
    if (requested.has("bookings")) {
        DATA_CATEGORY_KEYS.forEach((key) => requested.add(key));
    }
    return requested;
}

export const LINKED_COLLECTIONS = Object.freeze({
    testbookings: { model: newBooking, label: "Bookings", category: "bookings" },
    reports: { model: reports, label: "Report data (results)", category: "results" },
    bookedtestsvalues: { model: bookedTestsresult, label: "Entered test values", category: "results" },
    customizations: { model: customization, label: "PDF customization & attachments", category: "pdf" },
    invoices: { model: invoices, label: "Invoices", category: "pdf" },
    acceptedbarcodes: { model: acceptedBarcode, label: "Accepted samples / barcodes", category: "samples" },
    conversations: { model: Conversation, label: "Booking chats", category: "communication" },
    notificationdeliveries: { model: NotificationDelivery, label: "WhatsApp / e-mail delivery logs", category: "communication" },
    notifications: { model: Notification, label: "In-app notifications", category: "communication" },
    lisdata: { model: lisdata, label: "LIS machine data", category: "lis" },
});

export const collectionLabel = (key) => LINKED_COLLECTIONS[key]?.label || key;

/**
 * Orphan sweep specification: child collections linked by a bookingId string,
 * with the index used to stream their distinct booking ids cheaply.
 */
export const ORPHAN_SPECS = Object.freeze([
    {
        key: "reports",
        category: "results",
        linkField: "bookingId",
        hint: { tenantId: 1, bookingId: 1 },
        ageFields: ["createdAt", "updatedAt"],
        projection: { _id: 1, bookingId: 1, createdAt: 1, updatedAt: 1, isdocumented: 1, "CategoryAndTest.tests.isDocumented": 1 },
        isDocumented: (doc) => doc?.isdocumented === true
            || (doc?.CategoryAndTest || []).some((group) => (group?.tests || []).some((row) => row?.isDocumented === true || row?.isDocumented === "true")),
    },
    {
        key: "customizations",
        category: "pdf",
        linkField: "bookingId",
        hint: { tenantId: 1, bookingId: 1 },
        ageFields: ["createdAt", "updatedAt"],
        projection: {
            _id: 1, bookingId: 1, createdAt: 1, updatedAt: 1, isdocumented: 1, format: 1,
            "attachments.publicId": 1, "attachments.resourceType": 1, "attachments.fileType": 1,
        },
        // Attachment documents are always flagged isdocumented=true by the app; keeping
        // them 12 months when their booking is gone is the safe choice.
        isDocumented: (doc) => doc?.isdocumented === true,
        hasAttachments: true,
    },
    {
        key: "acceptedbarcodes",
        category: "samples",
        linkField: "bookingId",
        hint: { tenantId: 1, bookingId: 1 },
        ageFields: ["createdAt", "updatedAt"],
        projection: { _id: 1, bookingId: 1, createdAt: 1, updatedAt: 1 },
        isDocumented: () => false,
    },
    {
        key: "conversations",
        category: "communication",
        linkField: "bookingId",
        hint: { tenantId: 1, bookingId: 1 },
        ageFields: ["lastMessage.timestamp"],
        projection: { _id: 1, bookingId: 1, "lastMessage.timestamp": 1 },
        isDocumented: () => false,
    },
    {
        key: "notificationdeliveries",
        category: "communication",
        linkField: "bookingId",
        hint: { tenantId: 1, bookingId: 1, createdAt: -1 },
        ageFields: ["createdAt", "updatedAt"],
        projection: { _id: 1, bookingId: 1, createdAt: 1, updatedAt: 1 },
        isDocumented: () => false,
    },
]);

/** Collections the cleanup engine never deletes from (shown in the UI for transparency). */
export const PROTECTED_DATA = Object.freeze([
    "Ledger / wallet transactions (ledgers)",
    "Users, staff, tenants (labs) and their wallets & commissions",
    "Test, panel and package catalogue",
    "Targets, orders, products, payments, subscriptions",
    "Doctors, labs, templates, print settings, signatures",
]);
