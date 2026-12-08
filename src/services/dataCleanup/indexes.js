import { newBooking } from "../../models/NewBooking.model.js";
import { invoices } from "../../models/invoicepdf.model.js";
import { customization } from "../../models/printsetting.model.js";
import { Notification } from "../../models/notification.model.js";

/*
 * Indexes the cleanup engine relies on. They are created (if missing) before a
 * preview / cleanup and by the "Optimize" job. createIndex is idempotent and an
 * index that already exists with the same key (under any name) is reused.
 * Existing indexes are never dropped automatically.
 */
export const RECOMMENDED_INDEXES = Object.freeze([
    {
        model: newBooking,
        key: { tenantId: 1, createdAt: 1, _id: 1 },
        options: { name: "dc_tenant_createdAt_id" },
        purpose: "Finds each lab's old bookings quickly (cleanup and date-wise lists).",
        requiredForCleanup: true,
    },
    {
        model: newBooking,
        key: { "tableData.barcodeId": 1 },
        options: { name: "dc_barcode" },
        purpose: "Checks whether a barcode is still used by any booking (safe LIS cleanup, barcode search).",
        requiredForCleanup: true,
    },
    {
        model: invoices,
        key: { tenantId: 1, bookingId: 1 },
        options: { name: "dc_tenant_booking" },
        purpose: "Finds a booking's invoices without scanning the whole collection.",
        requiredForCleanup: true,
    },
    {
        model: customization,
        key: { "attachments.publicId": 1 },
        options: { name: "dc_attachment_publicId", partialFilterExpression: { "attachments.publicId": { $exists: true } } },
        purpose: "Makes sure an attachment file shared by another record is never deleted from Cloudinary.",
        requiredForCleanup: true,
    },
    {
        model: Notification,
        key: { "relatedData.bookingId": 1 },
        options: { name: "dc_related_booking", partialFilterExpression: { "relatedData.bookingId": { $exists: true } } },
        purpose: "Finds a booking's in-app notifications without scanning the whole collection.",
        requiredForCleanup: true,
    },
]);

const keySignature = (key) => JSON.stringify(Object.entries(key));

export async function listIndexesSafe(collection) {
    try {
        return await collection.listIndexes().toArray();
    } catch (error) {
        // NamespaceNotFound: the collection does not exist yet.
        if (error?.code === 26) return [];
        throw error;
    }
}

export async function getRecommendedIndexStatus() {
    const cache = new Map();
    const status = [];
    for (const spec of RECOMMENDED_INDEXES) {
        const collection = spec.model.collection;
        const name = collection.collectionName;
        if (!cache.has(name)) cache.set(name, await listIndexesSafe(collection));
        const existing = cache.get(name).find((index) => keySignature(index.key) === keySignature(spec.key));
        status.push({
            collection: name,
            key: spec.key,
            name: spec.options.name,
            purpose: spec.purpose,
            exists: Boolean(existing),
            existingName: existing?.name || null,
        });
    }
    return status;
}

/** Creates the missing recommended indexes. Returns what was created / failed. */
export async function ensureRecommendedIndexes({ onlyRequired = false } = {}) {
    const created = [];
    const failed = [];
    const status = await getRecommendedIndexStatus();
    for (let index = 0; index < RECOMMENDED_INDEXES.length; index += 1) {
        const spec = RECOMMENDED_INDEXES[index];
        if (onlyRequired && !spec.requiredForCleanup) continue;
        if (status[index].exists) continue;
        const startedAt = Date.now();
        try {
            await spec.model.collection.createIndex(spec.key, spec.options);
            created.push({ collection: status[index].collection, name: spec.options.name, ms: Date.now() - startedAt });
        } catch (error) {
            failed.push({ collection: status[index].collection, name: spec.options.name, error: error?.message || String(error) });
        }
    }
    return { created, failed, status: await getRecommendedIndexStatus() };
}

export async function hasIndexNamedOrKey(collection, key) {
    const indexes = await listIndexesSafe(collection);
    return indexes.find((index) => keySignature(index.key) === keySignature(key))?.name || null;
}
