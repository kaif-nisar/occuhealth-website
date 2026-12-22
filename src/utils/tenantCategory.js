// Keeps the category stored on a test or panel inside its own tenant.
//
// A test/panel stores a copy of its category object. When a test is assigned by the
// super admin, or copied from one lab to another, that copy used to keep the SOURCE
// owner's category (super admin's, or the other lab's). The lab then saw a category in
// Edit Test that its own Category page does not have. These helpers map any category
// value onto the matching category of the target tenant.
import mongoose from "mongoose";
import { categorydb } from "../models/category.model.js";

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

const normalizeName = (name) => (typeof name === "string" ? name.trim().toLowerCase() : "");

const toIdString = (value) => {
    if (!value) return null;
    const str = String(value);
    return OBJECT_ID_RE.test(str) ? str : null;
};

// Accepts what has been stored as `category` over time: a category object, an array
// holding one, an ObjectId, an id string or a plain category name.
export const extractCategoryRef = (value) => {
    let entry = Array.isArray(value) ? value.find(Boolean) : value;
    if (entry === null || entry === undefined || entry === "") return { id: null, name: "" };
    if (entry instanceof mongoose.Types.ObjectId) return { id: String(entry), name: "" };
    if (typeof entry === "string") {
        const trimmed = entry.trim();
        return OBJECT_ID_RE.test(trimmed) ? { id: trimmed, name: "" } : { id: null, name: trimmed };
    }
    if (typeof entry === "object") {
        return {
            id: toIdString(entry._id ?? entry.id),
            name: typeof entry.category === "string" ? entry.category.trim() : "",
        };
    }
    return { id: null, name: "" };
};

// The plain object stored on a test/panel as its `category`.
export const toCategorySnapshot = (categoryDoc) => {
    if (!categoryDoc) return categoryDoc;
    const plain = typeof categoryDoc.toObject === "function" ? categoryDoc.toObject() : { ...categoryDoc };
    delete plain.__v;
    return plain;
};

export const buildTenantCategoryIndex = (categories = []) => {
    const index = {
        byId: new Map(),
        byOriginal: new Map(),
        byName: new Map(),
        sources: new Map(), // category docs of other owners, looked up by id
        maxOrderId: 0,
    };
    categories.forEach((category) => addToTenantCategoryIndex(index, category));
    return index;
};

export const addToTenantCategoryIndex = (index, category) => {
    if (!category) return;
    index.byId.set(String(category._id), category);
    if (category.originalCategoryId) {
        const originalId = String(category.originalCategoryId);
        if (!index.byOriginal.has(originalId)) index.byOriginal.set(originalId, category);
    }
    const nameKey = normalizeName(category.category);
    if (nameKey && !index.byName.has(nameKey)) index.byName.set(nameKey, category);
    if (Number(category.orderId) > index.maxOrderId) index.maxOrderId = Number(category.orderId);
};

// Pure lookup: the tenant's category for `ref`, or null.
// `sourceDoc` is the category document `ref.id` points to, when it belongs to someone else.
export const matchTenantCategory = (index, ref, sourceDoc = null) => {
    if (ref.id) {
        // 1. Already one of the tenant's own categories.
        if (index.byId.has(ref.id)) return index.byId.get(ref.id);
        // 2. The tenant's copy of this (super admin) category.
        if (index.byOriginal.has(ref.id)) return index.byOriginal.get(ref.id);
    }
    const sourceOriginalId = toIdString(sourceDoc?.originalCategoryId);
    if (sourceOriginalId) {
        // 3. The source is another lab's copy: use the tenant's copy of the same original.
        if (index.byId.has(sourceOriginalId)) return index.byId.get(sourceOriginalId);
        if (index.byOriginal.has(sourceOriginalId)) return index.byOriginal.get(sourceOriginalId);
    }
    // 4. Same name (current name of the source first, then the name stored on the test).
    for (const name of [sourceDoc?.category, ref.name]) {
        const match = index.byName.get(normalizeName(name));
        if (match) return match;
    }
    return null;
};

export const loadTenantCategoryIndex = async (tenantId, { session } = {}) => {
    const query = categorydb.find({ tenantId }).lean();
    if (session) query.session(session);
    return buildTenantCategoryIndex(await query);
};

const loadSourceCategory = async (index, id, session) => {
    if (!id) return null;
    if (index.sources.has(id)) return index.sources.get(id);
    const query = categorydb.findById(id).lean();
    if (session) query.session(session);
    const doc = await query;
    index.sources.set(id, doc || null);
    return doc || null;
};

// Finds the tenant's category for any stored category value. Never creates anything.
// Returns { category: <tenant category doc or null>, ref, sourceDoc }.
export const resolveTenantCategory = async (tenantId, categoryValue, { session, index } = {}) => {
    const tenantIndex = index || (await loadTenantCategoryIndex(tenantId, { session }));
    const ref = extractCategoryRef(categoryValue);

    let category = matchTenantCategory(tenantIndex, ref);
    let sourceDoc = null;
    if (!category && ref.id) {
        sourceDoc = await loadSourceCategory(tenantIndex, ref.id, session);
        category = matchTenantCategory(tenantIndex, ref, sourceDoc);
    }
    return { category, ref, sourceDoc };
};

// Like resolveTenantCategory, but when the tenant has no matching category it creates one
// (a copy of the source category), so the item's category always shows on the tenant's
// Category page. Used when tests/panels are assigned or copied into a tenant.
// Returns { category, created } — category is null only when the value carries no name.
export const ensureTenantCategory = async (tenantId, createdBy, categoryValue, { session, index } = {}) => {
    const tenantIndex = index || (await loadTenantCategoryIndex(tenantId, { session }));
    const { category, ref, sourceDoc } = await resolveTenantCategory(tenantId, categoryValue, { session, index: tenantIndex });
    if (category) return { category, created: false };

    const name = (typeof sourceDoc?.category === "string" && sourceDoc.category.trim()) || ref.name;
    if (!name) return { category: null, created: false };

    const baseCategoryId = sourceDoc ? (sourceDoc.originalCategoryId || sourceDoc._id) : null;
    tenantIndex.maxOrderId += 1;
    const [createdDoc] = await categorydb.create([{
        orderId: tenantIndex.maxOrderId,
        category: name,
        tenantId,
        createdBy,
        isBaseCategory: false,
        purchasedFromBaseCategory: Boolean(baseCategoryId),
        originalCategoryId: baseCategoryId,
        createdByRole: sourceDoc?.createdByRole === "superAdmin" ? "superAdmin" : "admin",
    }], session ? { session } : {});

    const created = createdDoc.toObject();
    addToTenantCategoryIndex(tenantIndex, created);
    return { category: created, created: true };
};
