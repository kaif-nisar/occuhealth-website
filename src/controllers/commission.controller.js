import { asyncHandler } from "../utils/asyncHandler.js";
import { testSchema } from "../models/newTest.model.js";
import { addPannel } from "../models/AddPannel.model.js";
import { Package } from "../models/addPackage.model.js";
import { Ledger } from "../models/ledger.model.js";
import { User } from "../models/user.model.js";
import { newBooking } from "../models/NewBooking.model.js";
import { doctors } from "../models/doctor.model.js";
import { bookingAddLab } from "../models/bookingLabName.model.js";
import { Types } from "mongoose";

/* =========================================================================
 * CHAIN PRICING RULES (Assign Price / Rate List)
 * -------------------------------------------------------------------------
 * Every user buys an item (test / panel / package) at the price its parent
 * assigned to it, and earns (child price - own price) on each child booking
 * (see bookingFinance.service.js). So the price given to a child must be:
 *   - not below the parent's own price (the parent would lose money), and
 *   - not above the item's MRP (final_price).
 * The lab admin is the root of the chain: its children are capped by MRP only.
 * ========================================================================= */

const PRICED_ITEM_MODELS = [
  { type: "test", label: "Test", model: testSchema, nameField: "Name", basePriceField: "Price", shortNameField: "Short_name", sampleField: "sampleType" },
  { type: "panel", label: "Panel", model: addPannel, nameField: "name", basePriceField: "price", shortNameField: "Short_name", sampleField: "sample_types" },
  { type: "package", label: "Package", model: Package, nameField: "packageName", basePriceField: "packageFee", shortNameField: "", sampleField: "testSample" },
];

const toObjectId = (value) => (Types.ObjectId.isValid(String(value || "")) ? new Types.ObjectId(String(value)) : null);
const idMatchValues = (id) => {
  const idStr = String(id || "");
  const objId = toObjectId(idStr);
  return objId ? [objId, idStr] : [idStr];
};
const getItemBasePrice = (doc, basePriceField) => {
  const raw = Number(doc?.[basePriceField]);
  return Number.isFinite(raw) && raw >= 0 ? roundMoney(raw) : 0;
};
const collectDownlineIds = (downlineMap, rootId) => {
  const ids = new Set();
  const queue = [String(rootId)];
  while (queue.length) {
    const current = queue.shift();
    for (const childId of downlineMap.get(current) || []) {
      const childStr = String(childId);
      if (ids.has(childStr)) continue;
      ids.add(childStr);
      queue.push(childStr);
    }
  }
  return ids;
};

const sameIdValue = (a, b) => a != null && b != null && String(a) === String(b);
const roundMoney = (value) => Math.round(Number(value) * 100) / 100;
const formatRs = (value) => `₹${roundMoney(value).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

const findAssignedEntry = (doc, userId) =>
  (Array.isArray(doc?.assignedPrices) ? doc.assignedPrices : []).find((entry) => sameIdValue(entry?.userId, userId));

const getItemMrp = (doc) => {
  const mrp = Number(doc?.final_price);
  return Number.isFinite(mrp) && mrp > 0 ? roundMoney(mrp) : 0;
};

const getItemName = (doc, nameField) => String(doc?.[nameField] || doc?.Name || doc?.name || doc?.packageName || "this item");

class PricingRuleError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

// Who is assigning: the lab admin (or admin's staff) or a franchisee-level user (or its staff)
const getPricingActor = (user) => {
  const role = user?.role;
  const parentRole = user?.parentRole;
  return {
    actorId: role === "staff" ? user?.parentUser : user?._id,
    tenantId: user?.tenantId?._id || user?.tenantId,
    isLabAdmin: role === "admin" || (role === "staff" && parentRole === "admin"),
  };
};

// The user receiving the price must belong to the lab, and (below the admin) be the assigner's own child
const loadPriceAssignee = async (actor, assigneeId) => {
  if (!Types.ObjectId.isValid(String(assigneeId || ""))) {
    throw new PricingRuleError(400, "Invalid franchisee selected.");
  }
  if (sameIdValue(assigneeId, actor.actorId)) {
    throw new PricingRuleError(400, "You cannot assign a price to yourself.");
  }

  const assignee = await User.findOne({ _id: assigneeId, tenantId: actor.tenantId })
    .select("role createdBy parentUser username fullName")
    .lean();
  if (!assignee) {
    throw new PricingRuleError(404, "Selected franchisee was not found in your lab.");
  }
  if (assignee.role === "admin" || assignee.role === "staff") {
    throw new PricingRuleError(400, "Prices can only be assigned to franchisee users.");
  }

  const isOwnChild = sameIdValue(assignee.createdBy, actor.actorId) || sameIdValue(assignee.parentUser, actor.actorId);
  if (!actor.isLabAdmin && !isOwnChild) {
    throw new PricingRuleError(403, "You can assign prices only to users created under your account.");
  }

  return { ...assignee, parentId: assignee.createdBy || assignee.parentUser || null };
};

/**
 * Lowest / highest price the assignee may get for this item.
 * min = what the assignee's parent itself pays (null when the parent is the lab admin).
 */
const resolveChainPriceLimits = ({ doc, actor, assignee }) => {
  const mrp = getItemMrp(doc);
  // A franchisee-level assigner is the parent itself; the admin may also price a deeper user,
  // whose floor is then that user's own parent.
  let floorOwnerId = null;
  if (!actor.isLabAdmin) {
    floorOwnerId = actor.actorId;
  } else if (assignee.parentId && !sameIdValue(assignee.parentId, actor.actorId)) {
    floorOwnerId = assignee.parentId;
  }
  const parentEntry = floorOwnerId ? findAssignedEntry(doc, floorOwnerId) : null;
  const parentPrice = parentEntry && Number.isFinite(Number(parentEntry.price)) ? roundMoney(parentEntry.price) : null;

  if (!actor.isLabAdmin && parentPrice === null) {
    throw new PricingRuleError(403, "This item is not assigned to you, so you cannot assign it further.");
  }

  return {
    minPrice: parentPrice,
    maxPrice: mrp,
    minLabel: actor.isLabAdmin ? "the parent user's price" : "your own price",
  };
};

const validateChainPrice = ({ price, minPrice, maxPrice, itemName, minLabel = "your own price" }) => {
  if (!Number.isFinite(price) || price <= 0) {
    return `Enter a valid assigned price for ${itemName}.`;
  }
  if (maxPrice > 0 && price > maxPrice) {
    return `Assigned price ${formatRs(price)} cannot be more than the MRP ${formatRs(maxPrice)} for ${itemName}.`;
  }
  if (minPrice !== null && price < minPrice) {
    return `Assigned price ${formatRs(price)} cannot be less than ${minLabel} ${formatRs(minPrice)} for ${itemName}.`;
  }
  return null;
};

/* -------------------------------------------------------------------------
 * The other side of the chain: a user's price may not go ABOVE what its own
 * users already pay for the item (they would then buy it below their parent's
 * price and the parent would lose money on every booking). Such a price is
 * refused unless the caller confirms `raiseChildren`; then every user below
 * that pays less is raised to its parent's new price, level by level.
 * ------------------------------------------------------------------------- */
const parentIdOf = (user) => user?.createdBy || user?.parentUser || null;

// parentId -> [childId] for the whole franchisee downline of `rootId` (same parent rule as bookings)
const loadDownline = async (tenantId, rootId, maxDepth = 10) => {
  const childrenOf = new Map();
  const seen = new Set([String(rootId)]);
  let frontier = new Set([String(rootId)]);
  for (let depth = 0; depth < maxDepth && frontier.size; depth += 1) {
    const ids = [...frontier].map((id) => new Types.ObjectId(id));
    const rows = await User.find({
      tenantId,
      role: { $nin: ["admin", "staff"] },
      $or: [{ createdBy: { $in: ids } }, { parentUser: { $in: ids } }],
    }).select("_id createdBy parentUser").lean();
    const next = new Set();
    for (const row of rows) {
      const id = String(row._id);
      const parentId = String(parentIdOf(row) || "");
      if (seen.has(id) || !frontier.has(parentId)) continue;
      seen.add(id);
      if (!childrenOf.has(parentId)) childrenOf.set(parentId, []);
      childrenOf.get(parentId).push(id);
      next.add(id);
    }
    frontier = next;
  }
  return childrenOf;
};

// Users below the assignee that would pay less than their parent once the assignee pays `newPrice`
const planDownlineRaises = (doc, downline, assigneeId, newPrice) => {
  const raises = [];
  const queue = [[String(assigneeId), newPrice]];
  while (queue.length) {
    const [userId, floor] = queue.shift();
    for (const childId of downline.get(userId) || []) {
      const entry = findAssignedEntry(doc, childId);
      const childPrice = entry ? roundMoney(entry.price) : null;
      if (childPrice === null || !Number.isFinite(childPrice) || childPrice >= floor) continue;
      raises.push({ userId: childId, from: childPrice, to: floor, direct: userId === String(assigneeId) });
      queue.push([childId, floor]);
    }
  }
  return raises;
};

const describeBlockedRaise = ({ raises, assigneeName, itemName, newPrice }) => {
  const direct = raises.filter((r) => r.direct);
  const lowest = Math.min(...direct.map((r) => r.from));
  return `${assigneeName} already gives ${itemName} to ${direct.length} of its own user(s) for less than ${formatRs(newPrice)} (lowest ${formatRs(lowest)}). ` +
    `Confirm to raise their price to ${formatRs(newPrice)} as well, or keep this price at ${formatRs(lowest)} or less.`;
};

// One update per item: raised users pay exactly their parent's new price (so their margin is 0)
const buildRaiseOp = (itemId, raises, at) => {
  if (!raises.length) return null;
  const $set = {};
  const arrayFilters = [];
  raises.forEach((raise, i) => {
    $set[`assignedPrices.$[r${i}].price`] = raise.to;
    $set[`assignedPrices.$[r${i}].commission`] = 0;
    $set[`assignedPrices.$[r${i}].assignedAt`] = at;
    arrayFilters.push({ [`r${i}.userId`]: { $in: [new Types.ObjectId(raise.userId), raise.userId] } });
  });
  return { updateOne: { filter: { _id: itemId }, update: { $set }, arrayFilters } };
};

// Keeps a loaded item in step with the writes queued for it (bulk saves validate later rows against it)
const applyPriceInMemory = (doc, assigneeId, newPrice, raises) => {
  const list = Array.isArray(doc.assignedPrices) ? doc.assignedPrices : (doc.assignedPrices = []);
  const own = findAssignedEntry(doc, assigneeId);
  if (own) own.price = newPrice;
  else list.push({ userId: assigneeId, price: newPrice });
  for (const raise of raises) {
    const entry = findAssignedEntry(doc, raise.userId);
    if (entry) entry.price = raise.to;
  }
};

/**
 * The assignee's price limits as the Assign Price / Rate List pages need them:
 * floor (whose price it may not go below) and the users directly below the assignee.
 */
const resolveAssigneeChainContext = async (req, assigneeId) => {
  if (!assigneeId || !Types.ObjectId.isValid(String(assigneeId))) return null;
  const actor = getPricingActor(req.user);
  if (!actor.actorId || !actor.tenantId) return null;
  const assignee = await User.findOne({ _id: assigneeId, tenantId: actor.tenantId }).select("createdBy parentUser").lean();
  if (!assignee) return null;
  const parentId = parentIdOf(assignee);
  let floorOwnerId = null;
  if (!actor.isLabAdmin) floorOwnerId = actor.actorId;
  else if (parentId && !sameIdValue(parentId, actor.actorId)) floorOwnerId = parentId;
  const downline = await loadDownline(actor.tenantId, assignee._id, 1);
  return {
    floorOwnerId: floorOwnerId ? String(floorOwnerId) : null,
    childIds: downline.get(String(assignee._id)) || [],
  };
};

// Adds chainMinPrice + assigneeChildPrices to a catalogue pipeline ($match first, then $project stages)
const withAssigneeChainFields = (pipeline, ctx) => {
  if (!ctx) return pipeline;
  const entries = { $ifNull: ["$assignedPrices", []] };
  const fields = {
    chainMinPrice: ctx.floorOwnerId
      ? {
        $ifNull: [{
          $let: {
            vars: { e: { $first: { $filter: { input: entries, as: "ap", cond: { $eq: [{ $toString: "$$ap.userId" }, ctx.floorOwnerId] } } } } },
            in: "$$e.price",
          },
        }, null],
      }
      : { $literal: null },
    assigneeChildPrices: {
      $map: {
        input: { $filter: { input: entries, as: "ap", cond: { $in: [{ $toString: "$$ap.userId" }, ctx.childIds] } } },
        as: "ap",
        in: "$$ap.price",
      },
    },
  };
  const keep = { chainMinPrice: 1, assigneeChildPrices: 1 };
  return pipeline.flatMap((stage, index) => {
    const next = stage.$project ? { $project: { ...stage.$project, ...keep } } : stage;
    return index === 0 ? [next, { $addFields: fields }] : [next];
  });
};
// Bulk price assignment API (Rate List). Every row follows the chain pricing rules;
// rows that break them are skipped and reported back instead of being saved.
const assignTestPrice = asyncHandler(async (req, res) => {
  try {
    const { items: rawItems } = req.body;
    const raiseChildren = req.body?.raiseChildren === true;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return res.status(400).json({ message: "No items to save." });
    }
    // The same item sent twice for one user: the last row wins
    const items = [...new Map(rawItems.map((item) => [
      `${item?.type}:${item?.testId}:${item?.franchiseeId}`,
      item,
    ])).values()];

    const actor = getPricingActor(req.user);
    if (!actor.actorId || !actor.tenantId) {
      return res.status(401).json({ message: "Your session is not linked to a lab. Please log in again." });
    }

    const failedItems = [];
    const fail = (item, reason) => failedItems.push({
      testId: item?.testId,
      testName: item?.testName || "",
      reason,
    });

    // Load every referenced item of this lab once
    const docsByType = {};
    for (const { type, model, nameField } of PRICED_ITEM_MODELS) {
      const ids = items
        .filter((item) => item?.type === type && Types.ObjectId.isValid(String(item?.testId || "")))
        .map((item) => item.testId);
      const docs = ids.length
        ? await model.find({ _id: { $in: ids }, tenantId: actor.tenantId }).select(`${nameField} final_price assignedPrices`).lean()
        : [];
      docsByType[type] = new Map(docs.map((doc) => [String(doc._id), doc]));
    }

    const assigneeCache = new Map();
    const downlineCache = new Map();
    const grouped = { test: [], panel: [], package: [] };
    let newCount = 0;
    let updatedCount = 0;
    let unchangedCount = 0;
    let raisedCount = 0;

    for (const item of items) {
      const { type, testId, price, commissionRate, franchiseeId } = item || {};
      const modelEntry = PRICED_ITEM_MODELS.find((m) => m.type === type);

      if (!modelEntry) { fail(item, "Unknown item type."); continue; }
      if (!Types.ObjectId.isValid(String(testId || ""))) { fail(item, "Invalid item id."); continue; }

      const doc = docsByType[type].get(String(testId));
      if (!doc) { fail(item, "Item not found in your lab."); continue; }

      let assignee = assigneeCache.get(String(franchiseeId));
      if (!assignee) {
        assignee = await loadPriceAssignee(actor, franchiseeId); // invalid franchisee => whole request is rejected
        assigneeCache.set(String(franchiseeId), assignee);
      }

      const itemName = getItemName(doc, modelEntry.nameField);
      const newPrice = roundMoney(price);
      let limits;
      try {
        limits = resolveChainPriceLimits({ doc, actor, assignee });
      } catch (ruleErr) {
        if (!(ruleErr instanceof PricingRuleError)) throw ruleErr;
        fail(item, ruleErr.message);
        continue;
      }
      const ruleError = validateChainPrice({ price: newPrice, ...limits, itemName });
      if (ruleError) { fail(item, ruleError); continue; }

      // Users below the assignee may not end up paying less than the assignee
      let downline = downlineCache.get(String(assignee._id));
      if (!downline) {
        downline = await loadDownline(actor.tenantId, assignee._id);
        downlineCache.set(String(assignee._id), downline);
      }
      const raises = planDownlineRaises(doc, downline, assignee._id, newPrice);
      if (raises.length && !raiseChildren) {
        fail(item, describeBlockedRaise({ raises, assigneeName: assignee.username || "This user", itemName, newPrice }));
        continue;
      }

      const previous = findAssignedEntry(doc, assignee._id);
      if (!previous) newCount += 1;
      else if (roundMoney(previous.price) !== newPrice) updatedCount += 1;
      else unchangedCount += 1;
      raisedCount += raises.length;
      applyPriceInMemory(doc, String(assignee._id), newPrice, raises);

      grouped[type].push({
        testId: String(testId),
        price: newPrice,
        commissionRate: Number.isFinite(Number(commissionRate)) ? Number(commissionRate) : 0,
        basePrice: limits.maxPrice || newPrice,
        franchiseeId: String(assignee._id),
        assignedBy: String(actor.actorId),
        raises,
      });
    }

    // Per row: raise the users below first (never leaves anyone under their parent if a later
    // write fails), then replace the assignee's entry: $pull then $push, in order.
    // (native ops, so a legacy entry saved with a string userId is removed too instead of being duplicated)
    const assignedAt = new Date();
    const buildReplaceOps = (rows) => rows.flatMap((row) => {
      const itemId = new Types.ObjectId(row.testId);
      const assigneeObjectId = new Types.ObjectId(row.franchiseeId);
      const raiseOp = buildRaiseOp(itemId, row.raises, assignedAt);
      return [
        ...(raiseOp ? [raiseOp] : []),
        {
          updateOne: {
            filter: { _id: itemId },
            update: { $pull: { assignedPrices: { userId: { $in: [assigneeObjectId, row.franchiseeId] } } } },
          },
        },
        {
          updateOne: {
            filter: { _id: itemId },
            update: {
              $push: {
                assignedPrices: {
                  userId: assigneeObjectId,
                  assignedBy: new Types.ObjectId(row.assignedBy),
                  price: row.price,
                  basePrice: row.basePrice,
                  commission: row.commissionRate,
                  assignedAt,
                },
              },
            },
          },
        },
      ];
    });

    const runBulk = (model, rows) => (rows.length
      ? model.collection.bulkWrite(buildReplaceOps(rows), { ordered: true })
      : Promise.resolve(null));

    await Promise.all([
      runBulk(testSchema, grouped.test),
      runBulk(addPannel, grouped.panel),
      runBulk(Package, grouped.package),
    ]);

    const testSuccess = grouped.test.length;
    const panelSuccess = grouped.panel.length;
    const packageSuccess = grouped.package.length;
    const savedCount = testSuccess + panelSuccess + packageSuccess;
    const successCount = newCount + updatedCount;

    res.status(200).json({
      message: `${savedCount} price(s) saved (${newCount} newly assigned, ${updatedCount} changed, ${unchangedCount} unchanged).` +
        `${raisedCount ? ` ${raisedCount} downline price(s) raised to match.` : ""} ${failedItems.length} item(s) skipped.`,
      successCount,
      savedCount,
      newCount,
      updatedCount,
      unchangedCount,
      raisedCount,
      testSuccess,
      panelSuccess,
      packageSuccess,
      failedCount: failedItems.length,
      failedIds: failedItems.map((failed) => String(failed.testId ?? "")),
      failedItems: failedItems.slice(0, 10), // Just show first 10 failed items
    });
  } catch (error) {
    if (error instanceof PricingRuleError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error("Error during bulk assignment:", error);
    res
      .status(500)
      .json({ message: "Error during bulk assignment", error: error.message });
  }
});

// Helper function to update prices without full document validation
async function updatePricesWithoutValidation(model, id, priceData) {
  try {
    // First get existing assignedPrices
    const document = await model.findById(id);
    if (!document) return false;

    // Create or update the assignedPrices array
    let assignedPrices = document.assignedPrices || [];

    const existingIndex = assignedPrices.findIndex(
      (entry) =>
        entry.userId && entry.userId.toString() === priceData.userId.toString()
    );

    if (existingIndex !== -1) {
      // Update existing entry
      assignedPrices[existingIndex] = {
        ...assignedPrices[existingIndex],
        ...priceData,
      };
    } else {
      // Add new entry
      assignedPrices.push(priceData);
    }

    // Update using findOneAndUpdate to bypass full validation
    const result = await model.findOneAndUpdate(
      { _id: id },
      { $set: { assignedPrices: assignedPrices } },
      { new: true }
    );

    if (!result) {
      console.error(`Failed to update document (${id}) in ${model.modelName}`);
    }



    return !!result;
  } catch (error) {
    console.error(`Error updating prices:`, error);
    return false;
  }
}

import mongoose from "mongoose";

const assignSingleTestPrice = asyncHandler(async (req, res) => {
  try {
    const { testId, price, commissionRate, franchiseeId, testType } = req.body;
    const raiseChildren = req.body?.raiseChildren === true;

    if (!Types.ObjectId.isValid(String(testId || ""))) {
      return res.status(400).json({ success: false, message: "Select a valid test, panel or package." });
    }

    const actor = getPricingActor(req.user);
    if (!actor.actorId || !actor.tenantId) {
      return res.status(401).json({ success: false, message: "Your session is not linked to a lab. Please log in again." });
    }

    const assignee = await loadPriceAssignee(actor, franchiseeId);

    // Find the item in this lab (the caller may name its type; otherwise every catalogue is tried)
    const candidates = PRICED_ITEM_MODELS.filter((m) => !testType || m.type === testType);
    let item = null;
    for (const entry of (candidates.length ? candidates : PRICED_ITEM_MODELS)) {
      const doc = await entry.model.findOne({ _id: testId, tenantId: actor.tenantId })
        .select(`${entry.nameField} final_price assignedPrices`)
        .lean();
      if (doc) {
        item = { ...entry, doc };
        break;
      }
    }
    if (!item) {
      return res.status(404).json({ success: false, message: "No matching test, panel, or package found in your lab." });
    }

    const itemName = getItemName(item.doc, item.nameField);
    const newPrice = roundMoney(price);
    const { minPrice, maxPrice, minLabel } = resolveChainPriceLimits({ doc: item.doc, actor, assignee });
    const ruleError = validateChainPrice({ price: newPrice, minPrice, maxPrice, minLabel, itemName });
    if (ruleError) {
      return res.status(400).json({ success: false, message: ruleError, minPrice, maxPrice });
    }

    // Users below the assignee may not end up paying less than the assignee
    const downline = await loadDownline(actor.tenantId, assignee._id);
    const raises = planDownlineRaises(item.doc, downline, assignee._id, newPrice);
    if (raises.length && !raiseChildren) {
      const direct = raises.filter((r) => r.direct);
      return res.status(409).json({
        success: false,
        code: "DOWNLINE_PRICE_BELOW",
        message: describeBlockedRaise({ raises, assigneeName: assignee.username || "This user", itemName, newPrice }),
        directUsersBelow: direct.length,
        totalUsersToRaise: raises.length,
        lowestUserPrice: Math.min(...direct.map((r) => r.from)),
      });
    }

    const assigneeObjectId = new Types.ObjectId(String(assignee._id));
    const priceData = {
      userId: assigneeObjectId,
      price: newPrice,
      basePrice: maxPrice || newPrice,
      commission: Number.isFinite(Number(commissionRate)) ? Number(commissionRate) : 0,
      assignedBy: new Types.ObjectId(String(actor.actorId)),
      assignedAt: new Date(),
    };

    // Raise the users below first: if a later write fails, nobody is left under their parent's price.
    const raiseOp = buildRaiseOp(item.doc._id, raises, priceData.assignedAt);
    if (raiseOp) {
      await item.model.collection.updateOne(raiseOp.updateOne.filter, raiseOp.updateOne.update, { arrayFilters: raiseOp.updateOne.arrayFilters });
    }

    // Replace only this user's entry. The item's MRP (final_price) belongs to the lab and is never changed here.
    // (native $pull so legacy entries stored with a string userId are removed as well)
    await item.model.collection.updateOne(
      { _id: item.doc._id },
      { $pull: { assignedPrices: { userId: { $in: [assigneeObjectId, String(assignee._id)] } } } }
    );
    await item.model.updateOne({ _id: item.doc._id }, { $push: { assignedPrices: priceData } });

    if (req.user.role === "staff") {
      await User.findByIdAndUpdate(req.user._id, {
        $push: {
          activities: {
            activityType: "other",
            details: {
              staffId: req.user._id,
              staffName: req.user.fullName,
              action: "Staff assigned a single price",
              franchiseeId: assigneeObjectId,
              testId: item.doc._id,
            },
            reference: {
              model: "singlePriceAssignment",
              id: assigneeObjectId,
            },
            timestamp: new Date(),
          },
        },
      });
    }

    return res.status(200).json({
      success: true,
      message: `Price ${formatRs(newPrice)} assigned successfully for ${item.label} "${itemName}".` +
        (raises.length ? ` ${raises.length} user(s) below ${assignee.username || "this user"} were raised to ${formatRs(newPrice)}.` : ""),
      warning: "",
      raisedUsers: raises.length,
      data: priceData,
    });
  } catch (error) {
    if (error instanceof PricingRuleError) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error("Single price assignment error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});


// const getAssignedTests = async (req, res) => {
//   try {
//     const { userId, oldId } = req.query; // Franchisee ID passed in the query parameters

//     if (!userId) {
//       return res.status(400).json({ message: 'User ID is required' });
//     }

//     let tests;

//     if (oldId) {
//       // Fetch tests assigned to the specific franchisee (oldId)
//       tests = await testSchema.find({
//         'assignedPrices.userId': oldId,
//       }).select('Name Price final_price assignedPrices sampleType');
//     } else {
//       // Fetch tests assigned to the current user (userId)
//       tests = await testSchema.find({
//         'assignedPrices.userId': userId,
//       }).select('Name Price final_price assignedPrices sampleType');
//     }

//     // Filter assignedPrices for the specific franchisee and include calculated prices
//     const result = tests.map(test => {
//       const assignedToUser = test.assignedPrices.find(ap => ap.userId.toString() === (oldId || userId));
//       const assignedByUser = test.assignedPrices.find(ap => ap.assignedBy.toString() === userId);

//       return {
//         testId: test._id,
//         testName: test.Name,
//         basePrice: test.Price,
//         mrpPrice: test.final_price,
//         sampleType: test.sampleType,
//         myPrice: assignedToUser?.price || 0,
//         assignedPriceToUser: assignedToUser ? assignedToUser.price : null,
//         commissionToUser: assignedToUser ? assignedToUser.commission : null,
//         assignedPriceByUser: assignedByUser ? assignedByUser.price : null,
//         commissionByUser: assignedByUser ? assignedByUser.commission : null,
//       };
//     });

//     res.status(200).json(result);
//   } catch (error) {
//     console.error(error);
//     res.status(500).json({ message: 'Internal Server Error' });
//   }
// };

const resolveCatalogUserId = async (req, requestedUserId) => {
  const role = req.user?.role;
  const parentRole = req.user?.parentRole;
  const actorId = role === "staff" ? req.user.parentUser : req.user?._id;

  if (role === "admin" || (role === "staff" && parentRole === "admin")) {
    return requestedUserId || String(actorId);
  }

  if (requestedUserId && Types.ObjectId.isValid(requestedUserId) && String(requestedUserId) !== String(actorId)) {
    const isChild = await User.exists({
      _id: requestedUserId,
      $or: [{ parentUser: actorId }, { createdBy: actorId }]
    });
    if (isChild) {
      return String(requestedUserId);
    }
  }

  return String(actorId);
};

const getAssignedTests = async (req, res) => {
  try {
    const role = req.user?.role;
    const parentRole = req.user?.parentRole;
    const { userId: requestedUserId, oldId } = req.query;
    const userId = await resolveCatalogUserId(req, requestedUserId);

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    const rawTenantId = req.user?.tenantId?._id || req.user?.tenantId;
    const tenantId = Types.ObjectId.isValid(rawTenantId) ? new Types.ObjectId(rawTenantId) : rawTenantId;

    const oldObjectId = oldId && Types.ObjectId.isValid(oldId) ? new Types.ObjectId(oldId) : null;
    const oldIdStr = oldId ? String(oldId) : null;
    // Selected user's chain limits (Assign Price / Rate List): floor + what its own users pay
    const chainCtx = oldIdStr ? await resolveAssigneeChainContext(req, oldIdStr) : null;

    if (role === "admin" || (role === "staff" && parentRole === "admin")) {
      const pipeline = [
        { $match: { tenantId } },
        {
          $project: {
            testId: "$_id",
            testName: "$Name",
            basePrice: { $ifNull: ["$Price", 0] },
            mrpPrice: { $ifNull: ["$final_price", 0] },
            sampleType: { $ifNull: ["$sampleType", "N/A"] },
            Short_name: "$Short_name",
            createdAt: "$createdAt",
            ...(oldIdStr ? {
              matchedPrice: {
                $first: {
                  $filter: {
                    input: { $ifNull: ["$assignedPrices", []] },
                    as: "ap",
                    cond: {
                      $or: [
                        ...(oldObjectId ? [{ $eq: ["$$ap.userId", oldObjectId] }] : []),
                        { $eq: [{ $toString: "$$ap.userId" }, oldIdStr] }
                      ]
                    }
                  }
                }
              }
            } : {})
          }
        },
        {
          $project: {
            testId: 1,
            testName: 1,
            basePrice: 1,
            mrpPrice: 1,
            sampleType: 1,
            Short_name: 1,
            createdAt: 1,
            franchiseePrice: oldIdStr ? { $ifNull: ["$matchedPrice.price", "$basePrice"] } : "$basePrice",
            myPrice: oldIdStr ? { $ifNull: ["$matchedPrice.price", "$basePrice"] } : "$basePrice",
            assignedPriceToUser: oldIdStr ? { $ifNull: ["$matchedPrice.price", null] } : { $literal: null },
            commissionToUser: oldIdStr ? { $ifNull: ["$matchedPrice.commission", null] } : { $literal: null },
            isAssigned: oldIdStr ? { $ne: ["$matchedPrice", null] } : { $literal: false },
            // Role-neutral chain fields (Assign Price / Rate List): the lab admin is the chain root
            ownPrice: "$basePrice",
            childAssignedPrice: oldIdStr ? { $ifNull: ["$matchedPrice.price", null] } : { $literal: null },
            childCommission: oldIdStr ? { $ifNull: ["$matchedPrice.commission", null] } : { $literal: null },
            isChainRoot: { $literal: true }
          }
        }
      ];

      const result = await testSchema.aggregate(withAssigneeChainFields(pipeline, chainCtx));
      return res.status(200).json(result);
    } else {
      const userObjectId = Types.ObjectId.isValid(userId) ? new Types.ObjectId(userId) : null;
      const userIdStr = String(userId);

      const orConditions = [
        ...(userObjectId ? [{ "assignedPrices.userId": userObjectId }] : []),
        { "assignedPrices.userId": userIdStr }
      ];

      if (oldId) {
        if (oldObjectId && userObjectId) {
          orConditions.push({
            "assignedPrices.userId": oldObjectId,
            "assignedPrices.assignedBy": userObjectId
          });
        }
        orConditions.push({
          "assignedPrices.userId": oldIdStr,
          "assignedPrices.assignedBy": userIdStr
        });
      }

      const pipeline = [
        {
          $match: {
            $and: [
              { tenantId },
              { $or: orConditions }
            ]
          }
        },
        {
          $project: {
            testId: "$_id",
            testName: "$Name",
            basePrice: { $ifNull: ["$Price", 0] },
            mrpPrice: { $ifNull: ["$final_price", 0] },
            sampleType: { $ifNull: ["$sampleType", "N/A"] },
            Short_name: "$Short_name",
            createdAt: "$createdAt",
            assignedToUser: {
              $first: {
                $filter: {
                  input: { $ifNull: ["$assignedPrices", []] },
                  as: "ap",
                  cond: {
                    $or: [
                      ...(userObjectId ? [{ $eq: ["$$ap.userId", userObjectId] }] : []),
                      { $eq: [{ $toString: "$$ap.userId" }, userIdStr] }
                    ]
                  }
                }
              }
            },
            ...(oldIdStr ? {
              assignedToFranchisee: {
                $first: {
                  $filter: {
                    input: { $ifNull: ["$assignedPrices", []] },
                    as: "ap",
                    cond: {
                      $and: [
                        {
                          $or: [
                            ...(oldObjectId ? [{ $eq: ["$$ap.userId", oldObjectId] }] : []),
                            { $eq: [{ $toString: "$$ap.userId" }, oldIdStr] }
                          ]
                        },
                        {
                          $or: [
                            ...(userObjectId ? [{ $eq: ["$$ap.assignedBy", userObjectId] }] : []),
                            { $eq: [{ $toString: "$$ap.assignedBy" }, userIdStr] }
                          ]
                        }
                      ]
                    }
                  }
                }
              }
            } : {})
          }
        },
        {
          $project: {
            testId: 1,
            testName: 1,
            basePrice: 1,
            mrpPrice: 1,
            sampleType: 1,
            Short_name: 1,
            createdAt: 1,
            franchiseePrice: oldIdStr ? { $ifNull: ["$assignedToFranchisee.price", "$basePrice"] } : "$basePrice",
            assignedPriceToFranchisee: oldIdStr ? { $ifNull: ["$assignedToFranchisee.price", null] } : { $literal: null },
            commissionToFranchisee: oldIdStr ? { $ifNull: ["$assignedToFranchisee.commission", null] } : { $literal: null },
            myPrice: { $ifNull: ["$assignedToUser.price", "$basePrice"] },
            assignedPriceToUser: { $ifNull: ["$assignedToUser.price", null] },
            commissionToUser: { $ifNull: ["$assignedToUser.commission", null] },
            isAssigned: oldIdStr ? { $ne: ["$assignedToFranchisee", null] } : { $literal: false },
            // Role-neutral chain fields (Assign Price / Rate List): own price comes from the parent
            ownPrice: { $ifNull: ["$assignedToUser.price", null] },
            childAssignedPrice: oldIdStr ? { $ifNull: ["$assignedToFranchisee.price", null] } : { $literal: null },
            childCommission: oldIdStr ? { $ifNull: ["$assignedToFranchisee.commission", null] } : { $literal: null },
            isChainRoot: { $literal: false }
          }
        }
      ];

      const result = await testSchema.aggregate(withAssigneeChainFields(pipeline, chainCtx));
      return res.status(200).json(result);
    }
  } catch (error) {
    console.error("Error fetching assigned tests:", error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getAssignedPanels = async (req, res) => {
  try {
    const role = req.user?.role;
    const parentRole = req.user?.parentRole;
    const { userId: requestedUserId, oldId } = req.query;
    const userId = await resolveCatalogUserId(req, requestedUserId);

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    const rawTenantId = req.user?.tenantId?._id || req.user?.tenantId;
    const tenantId = Types.ObjectId.isValid(rawTenantId) ? new Types.ObjectId(rawTenantId) : rawTenantId;

    const oldObjectId = oldId && Types.ObjectId.isValid(oldId) ? new Types.ObjectId(oldId) : null;
    const oldIdStr = oldId ? String(oldId) : null;
    // Selected user's chain limits (Assign Price / Rate List): floor + what its own users pay
    const chainCtx = oldIdStr ? await resolveAssigneeChainContext(req, oldIdStr) : null;

    if (role === "admin" || (role === "staff" && parentRole === "admin")) {
      const pipeline = [
        { $match: { tenantId } },
        {
          $project: {
            panelId: "$_id",
            panelName: "$name",
            Short_name: "$Short_name",
            basePrice: { $ifNull: ["$price", 0] },
            tests: { $ifNull: ["$tests", []] },
            mrpPrice: { $ifNull: ["$final_price", 0] },
            sampleType: { $ifNull: ["$sample_types", "N/A"] },
            createdAt: "$createdAt",
            ...(oldIdStr ? {
              matchedPrice: {
                $first: {
                  $filter: {
                    input: { $ifNull: ["$assignedPrices", []] },
                    as: "ap",
                    cond: {
                      $or: [
                        ...(oldObjectId ? [{ $eq: ["$$ap.userId", oldObjectId] }] : []),
                        { $eq: [{ $toString: "$$ap.userId" }, oldIdStr] }
                      ]
                    }
                  }
                }
              }
            } : {})
          }
        },
        {
          $project: {
            panelId: 1,
            panelName: 1,
            Short_name: 1,
            basePrice: 1,
            tests: 1,
            mrpPrice: 1,
            sampleType: 1,
            createdAt: 1,
            franchiseePrice: oldIdStr ? { $ifNull: ["$matchedPrice.price", "$basePrice"] } : "$basePrice",
            myPrice: oldIdStr ? { $ifNull: ["$matchedPrice.price", "$basePrice"] } : "$basePrice",
            assignedPriceToUser: oldIdStr ? { $ifNull: ["$matchedPrice.price", null] } : { $literal: null },
            commissionToUser: oldIdStr ? { $ifNull: ["$matchedPrice.commission", null] } : { $literal: null },
            isAssigned: oldIdStr ? { $ne: ["$matchedPrice", null] } : { $literal: false },
            // Role-neutral chain fields (Assign Price / Rate List): the lab admin is the chain root
            ownPrice: "$basePrice",
            childAssignedPrice: oldIdStr ? { $ifNull: ["$matchedPrice.price", null] } : { $literal: null },
            childCommission: oldIdStr ? { $ifNull: ["$matchedPrice.commission", null] } : { $literal: null },
            isChainRoot: { $literal: true }
          }
        }
      ];

      const result = await addPannel.aggregate(withAssigneeChainFields(pipeline, chainCtx));
      return res.status(200).json(result);
    } else {
      const userObjectId = Types.ObjectId.isValid(userId) ? new Types.ObjectId(userId) : null;
      const userIdStr = String(userId);

      const orConditions = [
        ...(userObjectId ? [{ "assignedPrices.userId": userObjectId }] : []),
        { "assignedPrices.userId": userIdStr }
      ];

      if (oldId) {
        if (oldObjectId && userObjectId) {
          orConditions.push({
            "assignedPrices.userId": oldObjectId,
            "assignedPrices.assignedBy": userObjectId
          });
        }
        orConditions.push({
          "assignedPrices.userId": oldIdStr,
          "assignedPrices.assignedBy": userIdStr
        });
      }

      const pipeline = [
        {
          $match: {
            $and: [
              { tenantId },
              { $or: orConditions }
            ]
          }
        },
        {
          $project: {
            panelId: "$_id",
            panelName: "$name",
            Short_name: "$Short_name",
            basePrice: { $ifNull: ["$price", 0] },
            tests: { $ifNull: ["$tests", []] },
            mrpPrice: { $ifNull: ["$final_price", 0] },
            sampleType: { $ifNull: ["$sample_types", "N/A"] },
            createdAt: "$createdAt",
            assignedToUser: {
              $first: {
                $filter: {
                  input: { $ifNull: ["$assignedPrices", []] },
                  as: "ap",
                  cond: {
                    $or: [
                      ...(userObjectId ? [{ $eq: ["$$ap.userId", userObjectId] }] : []),
                      { $eq: [{ $toString: "$$ap.userId" }, userIdStr] }
                    ]
                  }
                }
              }
            },
            ...(oldIdStr ? {
              assignedToFranchisee: {
                $first: {
                  $filter: {
                    input: { $ifNull: ["$assignedPrices", []] },
                    as: "ap",
                    cond: {
                      $and: [
                        {
                          $or: [
                            ...(oldObjectId ? [{ $eq: ["$$ap.userId", oldObjectId] }] : []),
                            { $eq: [{ $toString: "$$ap.userId" }, oldIdStr] }
                          ]
                        },
                        {
                          $or: [
                            ...(userObjectId ? [{ $eq: ["$$ap.assignedBy", userObjectId] }] : []),
                            { $eq: [{ $toString: "$$ap.assignedBy" }, userIdStr] }
                          ]
                        }
                      ]
                    }
                  }
                }
              }
            } : {})
          }
        },
        {
          $project: {
            panelId: 1,
            panelName: 1,
            Short_name: 1,
            basePrice: 1,
            tests: 1,
            mrpPrice: 1,
            sampleType: 1,
            createdAt: 1,
            franchiseePrice: oldIdStr ? { $ifNull: ["$assignedToFranchisee.price", 0] } : { $literal: 0 },
            assignedPriceToFranchisee: oldIdStr ? { $ifNull: ["$assignedToFranchisee.price", null] } : { $literal: null },
            commissionToFranchisee: oldIdStr ? { $ifNull: ["$assignedToFranchisee.commission", null] } : { $literal: null },
            myPrice: { $ifNull: ["$assignedToUser.price", 0] },
            assignedPriceToUser: { $ifNull: ["$assignedToUser.price", null] },
            commissionToUser: { $ifNull: ["$assignedToUser.commission", null] },
            isAssigned: oldIdStr ? { $ne: ["$assignedToFranchisee", null] } : { $literal: false },
            // Role-neutral chain fields (Assign Price / Rate List): own price comes from the parent
            ownPrice: { $ifNull: ["$assignedToUser.price", null] },
            childAssignedPrice: oldIdStr ? { $ifNull: ["$assignedToFranchisee.price", null] } : { $literal: null },
            childCommission: oldIdStr ? { $ifNull: ["$assignedToFranchisee.commission", null] } : { $literal: null },
            isChainRoot: { $literal: false }
          }
        }
      ];

      const result = await addPannel.aggregate(withAssigneeChainFields(pipeline, chainCtx));
      return res.status(200).json(result);
    }
  } catch (error) {
    console.error("Error fetching assigned panels:", error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getAssignedPackages = async (req, res) => {
  try {
    const role = req.user?.role;
    const parentRole = req.user?.parentRole;
    const { userId: requestedUserId, oldId } = req.query;
    const userId = await resolveCatalogUserId(req, requestedUserId);

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    const rawTenantId = req.user?.tenantId?._id || req.user?.tenantId;
    const tenantId = Types.ObjectId.isValid(rawTenantId) ? new Types.ObjectId(rawTenantId) : rawTenantId;

    const oldObjectId = oldId && Types.ObjectId.isValid(oldId) ? new Types.ObjectId(oldId) : null;
    const oldIdStr = oldId ? String(oldId) : null;
    // Selected user's chain limits (Assign Price / Rate List): floor + what its own users pay
    const chainCtx = oldIdStr ? await resolveAssigneeChainContext(req, oldIdStr) : null;

    if (role === "admin" || (role === "staff" && parentRole === "admin")) {
      const pipeline = [
        { $match: { tenantId } },
        {
          $project: {
            packageId: "$_id",
            packageName: "$packageName",
            testNames: { $ifNull: ["$testname", []] },
            panelNames: { $ifNull: ["$pannelname", []] },
            basePrice: { $ifNull: ["$packageFee", 0] },
            mrpPrice: { $ifNull: ["$final_price", 0] },
            sampleType: { $ifNull: ["$testSample", []] },
            sample_types: { $ifNull: ["$pannelSample", []] },
            createdAt: "$createdAt",
            ...(oldIdStr ? {
              matchedPrice: {
                $first: {
                  $filter: {
                    input: { $ifNull: ["$assignedPrices", []] },
                    as: "ap",
                    cond: {
                      $or: [
                        ...(oldObjectId ? [{ $eq: ["$$ap.userId", oldObjectId] }] : []),
                        { $eq: [{ $toString: "$$ap.userId" }, oldIdStr] }
                      ]
                    }
                  }
                }
              }
            } : {})
          }
        },
        {
          $project: {
            packageId: 1,
            packageName: 1,
            testNames: 1,
            panelNames: 1,
            basePrice: 1,
            mrpPrice: 1,
            sampleType: 1,
            sample_types: 1,
            createdAt: 1,
            franchiseePrice: oldIdStr ? { $ifNull: ["$matchedPrice.price", "$basePrice"] } : "$basePrice",
            myPrice: oldIdStr ? { $ifNull: ["$matchedPrice.price", "$basePrice"] } : "$basePrice",
            assignedPriceToUser: oldIdStr ? { $ifNull: ["$matchedPrice.price", null] } : { $literal: null },
            commissionToUser: oldIdStr ? { $ifNull: ["$matchedPrice.commission", null] } : { $literal: null },
            isAssigned: oldIdStr ? { $ne: ["$matchedPrice", null] } : { $literal: false },
            // Role-neutral chain fields (Assign Price / Rate List): the lab admin is the chain root
            ownPrice: "$basePrice",
            childAssignedPrice: oldIdStr ? { $ifNull: ["$matchedPrice.price", null] } : { $literal: null },
            childCommission: oldIdStr ? { $ifNull: ["$matchedPrice.commission", null] } : { $literal: null },
            isChainRoot: { $literal: true }
          }
        }
      ];

      const result = await Package.aggregate(withAssigneeChainFields(pipeline, chainCtx));
      return res.status(200).json(result);
    } else {
      const userObjectId = Types.ObjectId.isValid(userId) ? new Types.ObjectId(userId) : null;
      const userIdStr = String(userId);

      const orConditions = [
        ...(userObjectId ? [{ "assignedPrices.userId": userObjectId }] : []),
        { "assignedPrices.userId": userIdStr }
      ];

      if (oldId) {
        if (oldObjectId && userObjectId) {
          orConditions.push({
            "assignedPrices.userId": oldObjectId,
            "assignedPrices.assignedBy": userObjectId
          });
        }
        orConditions.push({
          "assignedPrices.userId": oldIdStr,
          "assignedPrices.assignedBy": userIdStr
        });
      }

      const pipeline = [
        {
          $match: {
            $and: [
              { tenantId },
              { $or: orConditions }
            ]
          }
        },
        {
          $project: {
            packageId: "$_id",
            packageName: "$packageName",
            testNames: { $ifNull: ["$testname", []] },
            panelNames: { $ifNull: ["$pannelname", []] },
            basePrice: { $ifNull: ["$packageFee", 0] },
            mrpPrice: { $ifNull: ["$final_price", 0] },
            sampleType: { $ifNull: ["$testSample", []] },
            sample_types: { $ifNull: ["$pannelSample", []] },
            createdAt: "$createdAt",
            assignedToUser: {
              $first: {
                $filter: {
                  input: { $ifNull: ["$assignedPrices", []] },
                  as: "ap",
                  cond: {
                    $or: [
                      ...(userObjectId ? [{ $eq: ["$$ap.userId", userObjectId] }] : []),
                      { $eq: [{ $toString: "$$ap.userId" }, userIdStr] }
                    ]
                  }
                }
              }
            },
            ...(oldIdStr ? {
              assignedToFranchisee: {
                $first: {
                  $filter: {
                    input: { $ifNull: ["$assignedPrices", []] },
                    as: "ap",
                    cond: {
                      $and: [
                        {
                          $or: [
                            ...(oldObjectId ? [{ $eq: ["$$ap.userId", oldObjectId] }] : []),
                            { $eq: [{ $toString: "$$ap.userId" }, oldIdStr] }
                          ]
                        },
                        {
                          $or: [
                            ...(userObjectId ? [{ $eq: ["$$ap.assignedBy", userObjectId] }] : []),
                            { $eq: [{ $toString: "$$ap.assignedBy" }, userIdStr] }
                          ]
                        }
                      ]
                    }
                  }
                }
              }
            } : {})
          }
        },
        {
          $project: {
            packageId: 1,
            packageName: 1,
            testNames: 1,
            panelNames: 1,
            basePrice: 1,
            mrpPrice: 1,
            sampleType: 1,
            sample_types: 1,
            createdAt: 1,
            franchiseePrice: oldIdStr ? { $ifNull: ["$assignedToFranchisee.price", 0] } : { $literal: 0 },
            assignedPriceToFranchisee: oldIdStr ? { $ifNull: ["$assignedToFranchisee.price", null] } : { $literal: null },
            commissionToFranchisee: oldIdStr ? { $ifNull: ["$assignedToFranchisee.commission", null] } : { $literal: null },
            myPrice: { $ifNull: ["$assignedToUser.price", 0] },
            assignedPriceToUser: { $ifNull: ["$assignedToUser.price", null] },
            commissionToUser: { $ifNull: ["$assignedToUser.commission", null] },
            isAssigned: oldIdStr ? { $ne: ["$assignedToFranchisee", null] } : { $literal: false },
            // Role-neutral chain fields (Assign Price / Rate List): own price comes from the parent
            ownPrice: { $ifNull: ["$assignedToUser.price", null] },
            childAssignedPrice: oldIdStr ? { $ifNull: ["$assignedToFranchisee.price", null] } : { $literal: null },
            childCommission: oldIdStr ? { $ifNull: ["$assignedToFranchisee.commission", null] } : { $literal: null },
            isChainRoot: { $literal: false }
          }
        }
      ];

      const result = await Package.aggregate(withAssigneeChainFields(pipeline, chainCtx));
      return res.status(200).json(result);
    }
  } catch (error) {
    console.error("Error fetching assigned packages:", error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// API to get ledger entries for a specific user
const listCommission = asyncHandler(async (req, res) => {
  try {
    const { userId, startDate, endDate } = req.query;
    // Fetch ledger entries for the given user, filtered by date
    // Validate userId
    if (Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ error: "Invalid User ID format" });
    }

    // Build the query
    const query = {
      userId: new Types.ObjectId(userId),
      type: "credit",
    };
    if (startDate && endDate) {
      query.createdAt = {
        $gte: new Date(startDate),
        $lte: new Date(endDate),
      };
    } else {
      // If no date is provided, default to the last 7 days
      const today = new Date();
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(today.getDate() - 7);

      query.createdAt = {
        $gte: sevenDaysAgo,
        $lte: today,
      };
    }

    // Add condition to fetch entries where `remarks` is missing or null
    query.remarks = { $exists: false }; // Fetch only documents where `remarks` field is not present
    // Fetch ledger entries
    const ledgerEntries = await Ledger.find(query).sort({ createdAt: -1 });
    //  if (!ledgerEntries || ledgerEntries.length === 0) {
    //      return res.status(404).json({ message: "No ledger entries found" });
    //  }
    // Send successful response
    // console.log(ledgerEntries)
    res.status(200).json({ success: true, data: ledgerEntries });
  } catch (error) {
    console.error("Error fetching commission ledger:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch ledger entries" });
  }
});

// API to get ledger total amount for a specific user
const totalCommission = asyncHandler(async (req, res) => {
  const { userId, startDate, endDate } = req.query;

  // Validate userId
  if (Types.ObjectId.isValid(userId)) {
    return res.status(400).json({ error: "Invalid User ID format" });
  }

  // Base query
  const baseQuery = {
    userId: new Types.ObjectId(userId),
    type: "credit",
  };
  baseQuery.remarks = { $exists: false };
  // Fetch total commission
  const totalCommission = await Ledger.aggregate([
    { $match: baseQuery },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);

  // Today's date range
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayEnd = new Date();
  todayEnd.setHours(23, 59, 59, 999);

  const todayQuery = {
    ...baseQuery,
    createdAt: { $gte: todayStart, $lte: todayEnd },
  };

  const todayCommission = await Ledger.aggregate([
    { $match: todayQuery },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);

  // This month's date range
  const monthStart = new Date(
    todayStart.getFullYear(),
    todayStart.getMonth(),
    1
  );
  const monthEnd = new Date(
    todayStart.getFullYear(),
    todayStart.getMonth() + 1,
    0,
    23,
    59,
    59
  );

  const monthQuery = {
    ...baseQuery,
    createdAt: { $gte: monthStart, $lte: monthEnd },
  };

  const monthCommission = await Ledger.aggregate([
    { $match: monthQuery },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);

  res.status(200).json({
    success: true,
    data: {
      today: todayCommission[0]?.total || 0,
      month: monthCommission[0]?.total || 0,
      total: totalCommission[0]?.total || 0,
    },
  });
});

const getLedger = asyncHandler(async (req, res) => {
  try {
    const { franchiseeId, startDate, endDate } = req.query;

    // Validate inputs
    if (!franchiseeId || !startDate || !endDate) {
      return res.status(400).json({ error: "Missing required parameters" });
    }

    // Parse dates for querying
    const start = new Date(startDate);
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999); // Include end date till midnight

    // Fetch all ledger entries within the date range for the franchisee
    const ledgerEntries = await Ledger.find({
      franchiseeId,
      transactionDate: { $gte: start, $lte: end },
    }).sort({ transactionDate: 1 });

    // Calculate opening balance
    const openingBalance = await Ledger.aggregate([
      { $match: { franchiseeId, transactionDate: { $lt: start } } },
      {
        $group: {
          _id: null,
          balance: {
            $sum: {
              $subtract: [
                { $ifNull: ["$credit", 0] },
                { $ifNull: ["$debit", 0] },
              ],
            },
          },
        },
      },
    ]);

    const openingBalanceValue =
      openingBalance.length > 0 ? openingBalance[0].balance : 0;

    // Calculate closing balance
    let currentBalance = openingBalanceValue;
    ledgerEntries.forEach((entry) => {
      currentBalance += (entry.credit || 0) - (entry.debit || 0);
    });

    // Return ledger data
    res.json({
      openingBalance: openingBalanceValue,
      closingBalance: currentBalance,
      ledgerEntries,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

const getLedgerSummary = asyncHandler(async (req, res) => {
  try {
    const { franchiseeId, startDate, endDate } = req.query;

    // Validate inputs
    if (!franchiseeId || !startDate || !endDate) {
      return res.status(400).json({ message: "Missing required parameters" });
    }

    // Parse dates
    const start = new Date(startDate);
    const end = new Date(endDate);

    // Fetch all ledger entries for the franchisee within the date range
    const ledgerEntries = await Ledger.find({
      franchiseeId,
      transactionDate: { $gte: start, $lte: end },
    });

    if (!ledgerEntries.length) {
      return res
        .status(404)
        .json({ message: "No transactions found for the given range" });
    }

    // Calculate Opening and Closing Balances
    const openingBalance = ledgerEntries[0].balanceBeforeTransaction || 0;
    const closingBalance =
      ledgerEntries[ledgerEntries.length - 1].balanceAfterTransaction || 0;

    // Summarize amounts
    const summary = {
      openingBalance,
      closingBalance,
      bookingAmount: ledgerEntries
        .filter((e) => e.type === "booking")
        .reduce((sum, e) => sum + e.amount, 0),
      cancellationRefund: ledgerEntries
        .filter((e) => e.type === "refund")
        .reduce((sum, e) => sum + e.amount, 0),
      commissionAmount: ledgerEntries
        .filter((e) => e.type === "commission")
        .reduce((sum, e) => sum + e.amount, 0),
      depositAmount: ledgerEntries
        .filter((e) => e.type === "deposit")
        .reduce((sum, e) => sum + e.amount, 0),
      inventoryDebit: ledgerEntries
        .filter((e) => e.type === "inventoryDebit")
        .reduce((sum, e) => sum + e.amount, 0),
      debitedAdjusted: ledgerEntries
        .filter((e) => e.type === "adjustment")
        .reduce((sum, e) => sum + e.amount, 0),
    };

    res.json(summary);
  } catch (error) {
    console.error("Error fetching ledger summary:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});
// Helper function to parse date range accurately including seconds/milliseconds
function parseDateRange(startDate, endDate) {
  let start;
  let end;

  if (startDate) {
    if (typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      start = new Date(`${startDate}T00:00:00.000`);
    } else {
      start = new Date(startDate);
    }
  } else {
    start = new Date(0);
  }

  if (endDate) {
    if (typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      if (endDate >= todayStr) {
        // If end date is today or later, use the exact current moment down to milliseconds
        end = now;
      } else {
        // If end date is in the past, include the entire day up to 23:59:59.999
        end = new Date(`${endDate}T23:59:59.999`);
      }
    } else {
      end = new Date(endDate);
    }
  } else {
    end = new Date();
  }

  return { start, end };
}

async function getAccountSummary(userId, startDate, endDate, doctorId, labId) {
  const { start, end } = parseDateRange(startDate, endDate);

  const baseQuery = {
    userId,
    createdAt: { $gte: start, $lte: end },
  };

  // ---- Apply doctor/lab filter same as getLedgerEntries ----
  if (doctorId && doctorId !== 'all' && doctorId !== '') {
    let docObjId = null;
    try { docObjId = new Types.ObjectId(doctorId); } catch(e) {}
    let doctorName = '';
    if (docObjId) {
      try {
        const doctorDoc = await doctors.findById(doctorId).select('firstName lastName').lean();
        if (doctorDoc) {
          doctorName = ((doctorDoc.firstName || '') + ' ' + (doctorDoc.lastName || '')).trim();
        }
      } catch(e) {}
    }
    let bookingQuery = {};
    if (docObjId) {
      bookingQuery.$or = [{ savedDoctorId: docObjId }];
      if (doctorName) bookingQuery.$or.push({ doctorName: doctorName });
    } else {
      bookingQuery = { doctorName: { $regex: doctorId, $options: 'i' } };
    }
    const matchingBookings = await newBooking.find(bookingQuery).select('_id').lean();
    const bookingIds = matchingBookings.map(b => b._id);
    if (bookingIds.length > 0) {
      baseQuery.caseId = { $in: bookingIds };
    } else {
      throw new Error("No transactions found in the given date range");
    }
  }

  if (labId && labId !== 'all' && labId !== '') {
    let labObjId = null;
    try { labObjId = new Types.ObjectId(labId); } catch(e) {}
    let labName = '';
    if (labObjId) {
      try {
        const labDoc = await bookingAddLab.findById(labId).select('LabName').lean();
        if (labDoc) { labName = labDoc.LabName || ''; }
      } catch(e) {}
    }
    let labBookingQuery = {};
    if (labObjId) {
      labBookingQuery.$or = [{ savedLabId: labObjId }];
      if (labName) labBookingQuery.$or.push({ labName: labName });
    } else {
      labBookingQuery = { labName: { $regex: labId, $options: 'i' } };
    }
    const matchingBookings = await newBooking.find(labBookingQuery).select('_id').lean();
    const labBookingIds = matchingBookings.map(b => b._id);
    if (labBookingIds.length > 0) {
      if (baseQuery.caseId && baseQuery.caseId.$in) {
        const existingIds = baseQuery.caseId.$in.map(id => id.toString());
        const intersected = labBookingIds.filter(id => existingIds.includes(id.toString()));
        if (intersected.length > 0) {
          baseQuery.caseId = { $in: intersected };
        } else {
          throw new Error("No transactions found in the given date range");
        }
      } else {
        baseQuery.caseId = { $in: labBookingIds };
      }
    } else {
      throw new Error("No transactions found in the given date range");
    }
  }

  // Fetch ledger transactions within the range
  const transactions = await Ledger.find(baseQuery).sort({ createdAt: 1 });

  if (!transactions.length) {
    throw new Error("No transactions found in the given date range");
  }

  // Calculate opening balance from the first transaction in the range
  const openingBalance =
    transactions[0].balanceAfterTransaction - transactions[0].amount;

  // Calculate closing balance from the last transaction in the range
  const closingBalance =
    transactions[transactions.length - 1].balanceAfterTransaction;

  // Extract various amounts from transactions
  const summary = {
    openingBalance,
    closingBalance,
    // Commission: "credit" transactions with `description` as test IDs (e.g., "HL...").
    commission: transactions
      .filter((txn) => txn.type === "credit" && txn.description.match(/^HL\d+/))
      .reduce((sum, txn) => sum + txn.amount, 0),
    bookingAmount: transactions
      .filter(
        (txn) => txn.description.startsWith("Booking") && txn.type === "debit"
      )
      .reduce((sum, txn) => sum + txn.amount, 0),
    // Cancellation Refunds: "credit" transactions for cancellations/refunds.
    cancellationRefund: transactions
      .filter(
        (txn) =>
          txn.description.includes("Refund") ||
          txn.description.includes("Cancel")
      )
      .reduce((sum, txn) => sum + txn.amount, 0),

    // Deposits: "credit" transactions with `description` as "Received from ...".
    depositAmount: transactions
      .filter(
        (txn) => txn.type === "credit" && txn.description.startsWith("Received")
      )
      .reduce((sum, txn) => sum + txn.amount, 0),

    // Debit Adjusted Amount: "debit" transactions for online payments sent.
    debitedAdjustedAmount: transactions
      .filter(
        (txn) =>
          txn.type === "debit" && txn.description.startsWith("Transferred")
      )
      .reduce((sum, txn) => sum + txn.amount, 0),
  };

  return summary;
}

const accountSummary = asyncHandler(async (req, res) => {
  try {
    const { userId, startDate, endDate, doctorId, labId } = req.query; // Extract query parameters
    if (!startDate || !endDate) {
      return res.status(400).json({ error: "Missing required parameters" });
    }

    // Call the function to calculate summary
    const summary = await getAccountSummary(userId, startDate, endDate, doctorId, labId);

    // Send the result as response
    res.status(200).json(summary);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Something went wrong" });
  }
});

const getLedgerEntries = async (req, res) => {
  try {
    const { userId, startDate, endDate, doctorId, labId } = req.query;
    const { start, end } = parseDateRange(startDate, endDate);

    // Build base query
    const query = {
      userId: userId,
      createdAt: { $gte: start, $lte: end },
    };

    // If doctorId provided, find matching booking IDs
    if (doctorId && doctorId !== 'all' && doctorId !== '') {
      let docObjId = null;
      try { docObjId = new Types.ObjectId(doctorId); } catch(e) {}
      
      // Look up doctor name for name-based matching
      let doctorName = '';
      if (docObjId) {
        try {
          const doctorDoc = await doctors.findById(doctorId).select('firstName lastName').lean();
          if (doctorDoc) {
            doctorName = ((doctorDoc.firstName || '') + ' ' + (doctorDoc.lastName || '')).trim();
          }
        } catch(e) {}
      }

      let bookingQuery = {};
      if (docObjId) {
        bookingQuery.$or = [
          { savedDoctorId: docObjId }
        ];
        if (doctorName) {
          bookingQuery.$or.push({ doctorName: doctorName });
        }
      } else {
        bookingQuery = { doctorName: { $regex: doctorId, $options: 'i' } };
      }

      const matchingBookings = await newBooking.find(bookingQuery).select('_id').lean();
      const bookingIds = matchingBookings.map(b => b._id);
      if (bookingIds.length > 0) {
        query.caseId = { $in: bookingIds };
      } else {
        return res.json({ openingBalance: 0, transactions: [] });
      }
    }

    // If labId provided, find matching booking IDs
    if (labId && labId !== 'all' && labId !== '') {
      let labObjId = null;
      try { labObjId = new Types.ObjectId(labId); } catch(e) {}
      
      // Look up lab name for name-based matching
      let labName = '';
      if (labObjId) {
        try {
          const labDoc = await bookingAddLab.findById(labId).select('LabName').lean();
          if (labDoc) { labName = labDoc.LabName || ''; }
        } catch(e) {}
      }

      let labBookingQuery = {};
      if (labObjId) {
        labBookingQuery.$or = [
          { savedLabId: labObjId }
        ];
        if (labName) {
          labBookingQuery.$or.push({ labName: labName });
        }
      } else {
        labBookingQuery = { labName: { $regex: labId, $options: 'i' } };
      }

      const matchingBookings = await newBooking.find(labBookingQuery).select('_id').lean();
      const labBookingIds = matchingBookings.map(b => b._id);
      if (labBookingIds.length > 0) {
        if (query.caseId && query.caseId.$in) {
          // Intersect with existing doctor filter
          const existingIds = query.caseId.$in.map(id => id.toString());
          const intersected = labBookingIds.filter(id => existingIds.includes(id.toString()));
          if (intersected.length > 0) {
            query.caseId = { $in: intersected };
          } else {
            return res.json({ openingBalance: 0, transactions: [] });
          }
        } else {
          query.caseId = { $in: labBookingIds };
        }
      } else {
        return res.json({ openingBalance: 0, transactions: [] });
      }
    }

    // Fetch transactions within date range
    const transactions = await Ledger.find(query).sort({ createdAt: 1 }).populate('caseId');

    if (!transactions.length) {
      return res.json({ openingBalance: 0, transactions: [] });
    }

    // Prepare response with additional details
    const response = transactions.map((txn, index) => ({
      index: index + 1,
      franchiseeId: txn.userId,
      dateOfTransaction: txn.createdAt,
      debit: txn.type === "debit" ? txn.amount : null,
      credit: txn.type === "credit" ? txn.amount : null,
      remarks: txn.description || txn.remarks,
      reference: txn.transactionId || null,
      patient: txn.patientName || null,
      testName: txn.testDetails.map((obj) => {
        return obj.testName;
      }) || null,
      barcodeId: txn.sampleBarcodeId || null,
      closingBalance: txn.balanceAfterTransaction || null,
      discountamount: txn.discountamount || 0,
      discountunit: txn.discountunit || 0,
      booking: txn.caseId
    }));
    // Calculate opening balance
    const openingBalance =
      transactions[0].balanceAfterTransaction -
      (transactions[0].type === "debit"
        ? transactions[0].amount
        : -transactions[0].amount);
    console.log(openingBalance);
    res.json({ openingBalance, transactions: response });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
};

// ---- Get doctors & labs specific to a franchisee's bookings ----
const getFranchiseeDoctorsLabs = asyncHandler(async (req, res) => {
  try {
    const { franchiseeId } = req.query;
    if (!franchiseeId) {
      return res.status(400).json({ error: "franchiseeId is required" });
    }

    // Find all bookings for this franchisee — match on createdBy, subFranchiseeId, or franchisee string
    let franchiseeObjId = null;
    try { franchiseeObjId = new Types.ObjectId(franchiseeId); } catch(e) {}

    const orConditions = [{ franchisee: franchiseeId }];
    if (franchiseeObjId) {
      orConditions.push({ createdBy: franchiseeObjId });
      orConditions.push({ subFranchiseeId: franchiseeObjId });
    }

    const bookings = await newBooking.find({ 
      $or: orConditions
    }).select('savedDoctorId doctorName savedLabId labName').lean();

    // Extract unique doctors
    const doctorMap = new Map();
    bookings.forEach(b => {
      if (b.savedDoctorId) {
        const idStr = b.savedDoctorId.toString();
        if (!doctorMap.has(idStr)) {
          doctorMap.set(idStr, { _id: b.savedDoctorId, name: b.doctorName || '' });
        }
      } else if (b.doctorName) {
        // Doctor stored as name string only (not an ObjectId reference)
        const key = 'name:' + b.doctorName;
        if (!doctorMap.has(key)) {
          doctorMap.set(key, { _id: b.doctorName, name: b.doctorName });
        }
      }
    });

    // Extract unique labs
    const labMap = new Map();
    bookings.forEach(b => {
      if (b.savedLabId) {
        const idStr = b.savedLabId.toString();
        if (!labMap.has(idStr)) {
          labMap.set(idStr, { _id: b.savedLabId, name: b.labName || '' });
        }
      } else if (b.labName) {
        const key = 'name:' + b.labName;
        if (!labMap.has(key)) {
          labMap.set(key, { _id: b.labName, name: b.labName });
        }
      }
    });

    const doctorsList = Array.from(doctorMap.values());
    const labsList = Array.from(labMap.values());

    res.status(200).json({ doctors: doctorsList, labs: labsList });
  } catch (error) {
    console.error("Error fetching franchisee doctors/labs:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// Fetch business analytics for the current user and their sub-franchisees
const getBusinessAnalytics = asyncHandler(async (req, res) => {
  const { userId } = req.query; // Current user's ID
  const currentYear = new Date().getFullYear();
  const currentMonth = new Date().getMonth() + 1;

  if (!userId) {
    return res.status(400).json({ message: "User ID is required" });
  }

  try {
    // Fetch full year business data for the current user
    const userBusiness = await Ledger.aggregate([
      {
        $match: {
          userId: new Types.ObjectId(userId),
          type: "credit",
          createdAt: {
            $gte: new Date(currentYear, 0, 1), // Jan 1
            $lte: new Date(currentYear, 11, 31, 23, 59, 59), // Dec 31
          },
        },
      },
      {
        $group: {
          _id: {
            month: { $month: "$createdAt" },
            year: { $year: "$createdAt" },
          },
          totalBusiness: { $sum: "$amount" },
        },
      },
      { $sort: { "_id.month": 1 } },
    ]);
    console.log(userBusiness);
    // Fetch sub-franchisees
    const downlineFranchisees = await User.find({ createdBy: userId }).select(
      "_id username"
    );

    // Fetch current month's business data for sub-franchisees
    const downlineBusiness = await Ledger.aggregate([
      {
        $match: {
          userId: { $in: downlineFranchisees.map((f) => f._id) },
          type: "credit",
          createdAt: {
            $gte: new Date(currentYear, currentMonth - 1, 1),
            $lte: new Date(currentYear, currentMonth, 0, 23, 59, 59),
          },
        },
      },
      {
        $group: {
          _id: { userId: "$userId" },
          totalBusiness: { $sum: "$amount" },
        },
      },
    ]);

    // Format sub-franchisee data
    const downlineData = downlineFranchisees.map((franchisee) => {
      const thisMonthBusiness = downlineBusiness.find(
        (b) => b._id.userId.toString() === franchisee._id.toString()
      );
      return {
        franchiseeId: franchisee._id,
        franchiseeName: franchisee.username,
        thisMonthBusiness: thisMonthBusiness
          ? thisMonthBusiness.totalBusiness
          : 0,
      };
    });

    res.status(200).json({
      userBusiness,
      downlineData,
    });
  } catch (error) {
    console.error("Error fetching business analytics:", error);
    res.status(500).json({ message: "Internal Server Error" });
  }
});

/* =========================================================================
 * TRANSFER PRICING APIs
 * -------------------------------------------------------------------------
 * Copies assigned prices from a source franchisee to one or more target
 * franchisees (new or existing with overwrite warning), preserving all
 * chain pricing rules (floor, MRP, and optional downline raise).
 * ========================================================================= */

const countAssignedItemsByUser = async (tenantId) => {
  const tenantObjId = toObjectId(tenantId) || tenantId;
  const perModel = await Promise.all(
    PRICED_ITEM_MODELS.map(async ({ type, model }) => {
      const rows = await model.aggregate([
        { $match: { tenantId: tenantObjId, "assignedPrices.0": { $exists: true } } },
        { $project: { userIds: "$assignedPrices.userId" } },
        { $unwind: "$userIds" },
        { $group: { _id: { $toString: "$userIds" }, count: { $sum: 1 } } },
      ]);
      return { type, rows };
    })
  );

  const counts = new Map();
  for (const { type, rows } of perModel) {
    for (const row of rows) {
      if (!row?._id) continue;
      const entry = counts.get(row._id) || { test: 0, panel: 0, package: 0, total: 0 };
      entry[type] = row.count;
      entry.total += row.count;
      counts.set(row._id, entry);
    }
  }
  return counts;
};

const loadValidSourceFranchisee = async (actor, sourceId) => {
  if (!Types.ObjectId.isValid(String(sourceId || ""))) {
    throw new PricingRuleError(400, "Invalid source franchisee selected.");
  }

  const source = await User.findOne({ _id: sourceId, tenantId: actor.tenantId })
    .select("role createdBy parentUser username fullName city state isActive")
    .lean();
  if (!source) {
    throw new PricingRuleError(404, "Source franchisee was not found in your lab.");
  }
  if (source.role === "admin" || source.role === "staff") {
    throw new PricingRuleError(400, "Source must be a franchisee user.");
  }

  if (!actor.isLabAdmin) {
    const downline = await loadDownline(actor.tenantId, actor.actorId);
    const allowedIds = collectDownlineIds(downline, actor.actorId);
    const isDirect = sameIdValue(source.createdBy, actor.actorId) || sameIdValue(source.parentUser, actor.actorId);
    if (!isDirect && !allowedIds.has(String(source._id))) {
      throw new PricingRuleError(403, "You can copy prices only from franchisees in your downline.");
    }
  }

  return source;
};

const getTransferPricingFranchisees = asyncHandler(async (req, res) => {
  try {
    const actor = getPricingActor(req.user);
    if (!actor.actorId || !actor.tenantId) {
      return res.status(401).json({ success: false, message: "Your session is not linked to a lab. Please log in again." });
    }

    const [allUsers, countMap] = await Promise.all([
      User.find({
        tenantId: actor.tenantId,
        role: { $in: ["superFranchisee", "franchisee", "subFranchisee"] },
      })
        .select("_id username fullName role createdBy parentUser city state isActive createdAt")
        .sort({ createdAt: -1 })
        .lean(),
      countAssignedItemsByUser(actor.tenantId),
    ]);

    const userLabelMap = new Map();
    for (const u of allUsers) {
      userLabelMap.set(String(u._id), u.fullName ? `${u.username} (${u.fullName})` : u.username);
    }

    let eligibleIds = null;
    if (!actor.isLabAdmin) {
      const downline = await loadDownline(actor.tenantId, actor.actorId);
      eligibleIds = collectDownlineIds(downline, actor.actorId);
      for (const u of allUsers) {
        if (sameIdValue(u.createdBy, actor.actorId) || sameIdValue(u.parentUser, actor.actorId)) {
          eligibleIds.add(String(u._id));
        }
      }
    }

    const franchisees = allUsers
      .filter((u) => !eligibleIds || eligibleIds.has(String(u._id)))
      .map((u) => {
        const idStr = String(u._id);
        const parentId = parentIdOf(u);
        const isDirectChild = sameIdValue(u.createdBy, actor.actorId) || sameIdValue(u.parentUser, actor.actorId);
        return {
          _id: idStr,
          username: u.username,
          fullName: u.fullName || u.username,
          role: u.role,
          city: u.city || "",
          state: u.state || "",
          isActive: u.isActive !== false,
          createdAt: u.createdAt,
          parentId: parentId ? String(parentId) : null,
          parentName: parentId ? (userLabelMap.get(String(parentId)) || "Lab Admin") : "Lab Admin",
          canBeSource: true,
          canBeTarget: actor.isLabAdmin ? true : isDirectChild,
          counts: countMap.get(idStr) || { test: 0, panel: 0, package: 0, total: 0 },
        };
      });

    return res.status(200).json({
      success: true,
      isLabAdmin: actor.isLabAdmin,
      franchisees,
    });
  } catch (error) {
    if (error instanceof PricingRuleError) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error("Error loading transfer pricing franchisees:", error);
    return res.status(500).json({ success: false, message: "Failed to load franchisees." });
  }
});

const getTransferSourcePrices = asyncHandler(async (req, res) => {
  try {
    const actor = getPricingActor(req.user);
    if (!actor.actorId || !actor.tenantId) {
      return res.status(401).json({ success: false, message: "Your session is not linked to a lab. Please log in again." });
    }

    const { sourceId } = req.query;
    const sourceUser = await loadValidSourceFranchisee(actor, sourceId);
    const sourceMatchers = idMatchValues(sourceUser._id);
    const tenantObjId = toObjectId(actor.tenantId) || actor.tenantId;

    const modelResults = await Promise.all(
      PRICED_ITEM_MODELS.map(async (meta) => {
        const selectFields = [
          meta.nameField,
          meta.basePriceField,
          meta.shortNameField,
          meta.sampleField,
          "final_price",
          "assignedPrices",
        ].filter(Boolean).join(" ");

        const [docs, totalCount] = await Promise.all([
          meta.model.find({
            tenantId: tenantObjId,
            "assignedPrices.userId": { $in: sourceMatchers },
          }).select(selectFields).lean(),
          meta.model.countDocuments({ tenantId: tenantObjId }),
        ]);

        const mapped = [];
        for (const doc of docs) {
          const sourceEntry = findAssignedEntry(doc, sourceUser._id);
          const sourcePrice = sourceEntry ? roundMoney(sourceEntry.price) : null;
          if (sourcePrice === null || !Number.isFinite(sourcePrice)) continue;

          const labBasePrice = getItemBasePrice(doc, meta.basePriceField);
          const actorEntry = actor.isLabAdmin ? null : findAssignedEntry(doc, actor.actorId);
          const actorOwnPrice = actor.isLabAdmin
            ? labBasePrice
            : (actorEntry && Number.isFinite(Number(actorEntry.price)) ? roundMoney(actorEntry.price) : null);

          const rawSample = meta.sampleField ? doc[meta.sampleField] : "";
          const sampleType = Array.isArray(rawSample) ? rawSample.join(", ") : String(rawSample || "");

          mapped.push({
            key: `${meta.type}:${doc._id}`,
            id: String(doc._id),
            type: meta.type,
            typeLabel: meta.label,
            name: getItemName(doc, meta.nameField),
            shortName: meta.shortNameField ? String(doc[meta.shortNameField] || "") : "",
            sampleType,
            mrp: getItemMrp(doc),
            labBasePrice,
            actorOwnPrice,
            isChainRoot: actor.isLabAdmin,
            sourcePrice,
            sourceAssignedAt: sourceEntry.assignedAt || null,
          });
        }
        return { type: meta.type, totalCount, items: mapped };
      })
    );

    const items = modelResults.flatMap((r) => r.items)
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    const totalCatalogCount = modelResults.reduce((sum, r) => sum + r.totalCount, 0);

    return res.status(200).json({
      success: true,
      isLabAdmin: actor.isLabAdmin,
      sourceUser: {
        _id: String(sourceUser._id),
        username: sourceUser.username,
        fullName: sourceUser.fullName || sourceUser.username,
        role: sourceUser.role,
      },
      totalCatalogCount,
      items,
    });
  } catch (error) {
    if (error instanceof PricingRuleError) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error("Error loading source prices:", error);
    return res.status(500).json({ success: false, message: "Failed to load source franchisee prices." });
  }
});

const getTransferTargetStates = asyncHandler(async (req, res) => {
  try {
    const actor = getPricingActor(req.user);
    if (!actor.actorId || !actor.tenantId) {
      return res.status(401).json({ success: false, message: "Your session is not linked to a lab. Please log in again." });
    }

    const rawTargetIds = Array.isArray(req.body?.targetIds) ? req.body.targetIds : [];
    const targetIds = [...new Set(rawTargetIds.map((id) => String(id || "").trim()).filter(Boolean))];
    if (!targetIds.length) {
      return res.status(200).json({ success: true, targets: {} });
    }
    if (targetIds.length > 50) {
      return res.status(400).json({ success: false, message: "Select at most 50 target franchisees at once." });
    }

    // One target the caller may not price must not hide the others: it is reported back instead
    const targetContexts = [];
    const errors = {};
    for (const targetId of targetIds) {
      let assignee;
      try {
        assignee = await loadPriceAssignee(actor, targetId);
      } catch (ruleErr) {
        if (!(ruleErr instanceof PricingRuleError)) throw ruleErr;
        errors[targetId] = ruleErr.message;
        continue;
      }
      const downline = await loadDownline(actor.tenantId, assignee._id, 1);
      const directChildIds = downline.get(String(assignee._id)) || [];

      let floorOwnerId = null;
      if (!actor.isLabAdmin) {
        floorOwnerId = String(actor.actorId);
      } else if (assignee.parentId && !sameIdValue(assignee.parentId, actor.actorId)) {
        floorOwnerId = String(assignee.parentId);
      }

      targetContexts.push({
        targetId: String(assignee._id),
        assignee,
        floorOwnerId,
        directChildIds,
        existingPrices: {},
        floorPrices: {},
        downlineStats: {},
      });
    }

    const watchedUserIds = new Set();
    for (const ctx of targetContexts) {
      watchedUserIds.add(ctx.targetId);
      if (ctx.floorOwnerId) watchedUserIds.add(ctx.floorOwnerId);
      for (const childId of ctx.directChildIds) watchedUserIds.add(String(childId));
    }

    const watchedMatchers = [...watchedUserIds].flatMap((id) => idMatchValues(id));
    const tenantObjId = toObjectId(actor.tenantId) || actor.tenantId;

    await Promise.all(
      PRICED_ITEM_MODELS.map(async ({ type, model }) => {
        if (!watchedMatchers.length) return;
        const docs = await model.find({
          tenantId: tenantObjId,
          "assignedPrices.userId": { $in: watchedMatchers },
        }).select("_id assignedPrices").lean();

        for (const doc of docs) {
          const itemKey = `${type}:${doc._id}`;
          const priceByUser = new Map();
          for (const entry of doc.assignedPrices || []) {
            if (!entry?.userId) continue;
            const n = roundMoney(entry.price);
            if (Number.isFinite(n)) priceByUser.set(String(entry.userId), n);
          }

          for (const ctx of targetContexts) {
            if (priceByUser.has(ctx.targetId)) {
              ctx.existingPrices[itemKey] = priceByUser.get(ctx.targetId);
            }
            if (ctx.floorOwnerId && priceByUser.has(ctx.floorOwnerId)) {
              ctx.floorPrices[itemKey] = priceByUser.get(ctx.floorOwnerId);
            }
            if (ctx.directChildIds.length) {
              const childPrices = [];
              for (const childId of ctx.directChildIds) {
                if (priceByUser.has(String(childId))) childPrices.push(priceByUser.get(String(childId)));
              }
              if (childPrices.length) {
                ctx.downlineStats[itemKey] = {
                  count: childPrices.length,
                  lowest: Math.min(...childPrices),
                };
              }
            }
          }
        }
      })
    );

    const targets = {};
    for (const ctx of targetContexts) {
      targets[ctx.targetId] = {
        user: {
          _id: ctx.targetId,
          username: ctx.assignee.username,
          fullName: ctx.assignee.fullName || ctx.assignee.username,
          role: ctx.assignee.role,
          parentId: ctx.assignee.parentId ? String(ctx.assignee.parentId) : null,
        },
        floorOwnerId: ctx.floorOwnerId,
        existingCount: Object.keys(ctx.existingPrices).length,
        existingPrices: ctx.existingPrices,
        floorPrices: ctx.floorPrices,
        downlineStats: ctx.downlineStats,
      };
    }

    return res.status(200).json({ success: true, targets, errors });
  } catch (error) {
    if (error instanceof PricingRuleError) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error("Error loading target pricing states:", error);
    return res.status(500).json({ success: false, message: "Failed to load target franchisee pricing state." });
  }
});

const getUserDepthMap = async (tenantId) => {
  const users = await User.find({
    tenantId,
    role: { $nin: ["admin", "staff"] },
  }).select("_id createdBy parentUser").lean();

  const parentMap = new Map(users.map((u) => [String(u._id), parentIdOf(u) ? String(parentIdOf(u)) : ""]));
  const depthOf = (id) => {
    let depth = 0;
    let curr = String(id || "");
    const seen = new Set();
    while (curr && parentMap.has(curr) && !seen.has(curr) && depth < 20) {
      seen.add(curr);
      curr = parentMap.get(curr) || "";
      depth += 1;
    }
    return depth;
  };
  return { depthOf };
};

const transferTestPrices = asyncHandler(async (req, res) => {
  try {
    const actor = getPricingActor(req.user);
    if (!actor.actorId || !actor.tenantId) {
      return res.status(401).json({ success: false, message: "Your session is not linked to a lab. Please log in again." });
    }

    const { sourceId, transfers: rawTransfers } = req.body || {};
    if (sourceId) {
      await loadValidSourceFranchisee(actor, sourceId);
    }
    if (!Array.isArray(rawTransfers) || rawTransfers.length === 0) {
      return res.status(400).json({ success: false, message: "Select at least one target franchisee to transfer prices." });
    }

    // Deduplicate target entries (last wins) and validate assignees
    const transferByTarget = new Map();
    for (const t of rawTransfers) {
      if (!t?.targetId) continue;
      transferByTarget.set(String(t.targetId), t);
    }
    const dedupedTransfers = [...transferByTarget.values()];
    if (!dedupedTransfers.length) {
      return res.status(400).json({ success: false, message: "No valid target franchisee selected." });
    }

    const validatedTransfers = [];
    for (const transfer of dedupedTransfers) {
      const assignee = await loadPriceAssignee(actor, transfer.targetId);
      const rawItems = Array.isArray(transfer.items) ? transfer.items : [];
      const uniqueItems = [...new Map(
        rawItems
          .filter((item) => item?.type && item?.testId)
          .map((item) => [`${item.type}:${item.testId}`, item])
      ).values()];

      validatedTransfers.push({
        assignee,
        targetId: String(assignee._id),
        overwriteExisting: transfer.overwriteExisting !== false,
        raiseChildren: transfer.raiseChildren === true,
        items: uniqueItems,
      });
    }

    // Sort top-down so if a parent and child are both targets, parent prices are updated first
    const { depthOf } = await getUserDepthMap(actor.tenantId);
    validatedTransfers.sort((a, b) => depthOf(a.targetId) - depthOf(b.targetId));

    // Load all referenced catalog docs once
    const docsByType = {};
    for (const meta of PRICED_ITEM_MODELS) {
      const ids = [];
      const seenIds = new Set();
      for (const transfer of validatedTransfers) {
        for (const item of transfer.items) {
          if (item.type === meta.type && Types.ObjectId.isValid(String(item.testId)) && !seenIds.has(String(item.testId))) {
            seenIds.add(String(item.testId));
            ids.push(new Types.ObjectId(String(item.testId)));
          }
        }
      }
      const docs = ids.length
        ? await meta.model.find({ _id: { $in: ids }, tenantId: actor.tenantId })
          .select(`${meta.nameField} ${meta.basePriceField} final_price assignedPrices`)
          .lean()
        : [];
      docsByType[meta.type] = new Map(docs.map((doc) => [String(doc._id), doc]));
    }

    const downlineCache = new Map();
    const opsByType = { test: [], panel: [], package: [] };
    const assignedAt = new Date();

    const summary = {
      totalTargets: validatedTransfers.length,
      totalSaved: 0,
      newlyAssignedCount: 0,
      overwrittenCount: 0,
      unchangedCount: 0,
      skippedExistingCount: 0,
      raisedDownlineCount: 0,
      failedCount: 0,
      results: [],
    };

    for (const transfer of validatedTransfers) {
      const { assignee, targetId, overwriteExisting, raiseChildren, items } = transfer;
      let downline = downlineCache.get(targetId);
      if (!downline) {
        downline = await loadDownline(actor.tenantId, assignee._id);
        downlineCache.set(targetId, downline);
      }

      const targetSummary = {
        targetId,
        username: assignee.username,
        fullName: assignee.fullName || assignee.username,
        savedCount: 0,
        newlyAssignedCount: 0,
        overwrittenCount: 0,
        unchangedCount: 0,
        skippedExistingCount: 0,
        raisedDownlineCount: 0,
        failedCount: 0,
        failedItems: [],
      };

      const recordFailure = (item, reason, code = "") => {
        targetSummary.failedCount += 1;
        summary.failedCount += 1;
        if (targetSummary.failedItems.length < 25) {
          targetSummary.failedItems.push({
            type: item?.type,
            testId: String(item?.testId || ""),
            testName: item?.testName || "",
            reason,
            code,
          });
        }
      };

      for (const item of items) {
        const meta = PRICED_ITEM_MODELS.find((m) => m.type === item.type);
        if (!meta) { recordFailure(item, "Unknown item type."); continue; }
        if (!Types.ObjectId.isValid(String(item.testId || ""))) { recordFailure(item, "Invalid item ID."); continue; }

        const doc = docsByType[meta.type].get(String(item.testId));
        if (!doc) { recordFailure(item, "Item not found in your lab."); continue; }

        const itemName = getItemName(doc, meta.nameField);
        const namedItem = { ...item, testName: itemName };
        const previous = findAssignedEntry(doc, assignee._id);
        if (previous && !overwriteExisting) {
          targetSummary.skippedExistingCount += 1;
          summary.skippedExistingCount += 1;
          continue;
        }

        let limits;
        try {
          limits = resolveChainPriceLimits({ doc, actor, assignee });
        } catch (ruleErr) {
          if (!(ruleErr instanceof PricingRuleError)) throw ruleErr;
          recordFailure(namedItem, ruleErr.message);
          continue;
        }

        const newPrice = roundMoney(item.price);
        const ruleError = validateChainPrice({ price: newPrice, ...limits, itemName });
        if (ruleError) {
          recordFailure(namedItem, ruleError);
          continue;
        }

        const raises = planDownlineRaises(doc, downline, assignee._id, newPrice);
        if (raises.length && !raiseChildren) {
          recordFailure(
            namedItem,
            describeBlockedRaise({ raises, assigneeName: assignee.username || "This user", itemName, newPrice }),
            "DOWNLINE_PRICE_BELOW"
          );
          continue;
        }

        const isUnchanged = Boolean(previous) && roundMoney(previous.price) === newPrice;
        if (!previous) {
          targetSummary.newlyAssignedCount += 1;
          summary.newlyAssignedCount += 1;
        } else if (!isUnchanged) {
          targetSummary.overwrittenCount += 1;
          summary.overwrittenCount += 1;
        } else {
          targetSummary.unchangedCount += 1;
          summary.unchangedCount += 1;
        }

        targetSummary.raisedDownlineCount += raises.length;
        summary.raisedDownlineCount += raises.length;

        // Same price already saved and nobody below to raise: nothing to write
        if (isUnchanged && !raises.length) continue;

        targetSummary.savedCount += 1;
        summary.totalSaved += 1;

        applyPriceInMemory(doc, targetId, newPrice, raises);

        // Margin over the floor (or the lab's base price) in percent, as Assign Price stores it
        const referenceBase = limits.minPrice !== null ? limits.minPrice : getItemBasePrice(doc, meta.basePriceField);
        const commissionRate = referenceBase > 0 ? roundMoney(((newPrice - referenceBase) / referenceBase) * 100) : 0;

        const itemObjId = new Types.ObjectId(String(item.testId));
        const assigneeObjId = new Types.ObjectId(targetId);
        const raiseOp = buildRaiseOp(itemObjId, raises, assignedAt);
        if (raiseOp) opsByType[meta.type].push(raiseOp);
        opsByType[meta.type].push(
          {
            updateOne: {
              filter: { _id: itemObjId },
              update: { $pull: { assignedPrices: { userId: { $in: [assigneeObjId, targetId] } } } },
            },
          },
          {
            updateOne: {
              filter: { _id: itemObjId },
              update: {
                $push: {
                  assignedPrices: {
                    userId: assigneeObjId,
                    assignedBy: new Types.ObjectId(String(actor.actorId)),
                    price: newPrice,
                    basePrice: limits.maxPrice || newPrice,
                    commission: commissionRate,
                    assignedAt,
                  },
                },
              },
            },
          }
        );
      }

      summary.results.push(targetSummary);
    }

    const runChunkedBulk = async (model, ops) => {
      for (let i = 0; i < ops.length; i += 1000) {
        await model.collection.bulkWrite(ops.slice(i, i + 1000), { ordered: true });
      }
    };

    await Promise.all(
      PRICED_ITEM_MODELS.map(({ type, model }) => (opsByType[type].length ? runChunkedBulk(model, opsByType[type]) : Promise.resolve()))
    );

    // The prices are saved by now: a failed activity log must not report the transfer as failed
    if (req.user?.role === "staff") {
      try {
        await User.findByIdAndUpdate(req.user._id, {
          $push: {
            activities: {
              activityType: "other",
              details: {
                staffId: req.user._id,
                staffName: req.user.fullName,
                action: "Staff transferred franchisee pricing",
                sourceId: sourceId || null,
                targetIds: validatedTransfers.map((t) => t.targetId),
                totalSaved: summary.totalSaved,
              },
              reference: {
                model: "transferPricing",
                id: toObjectId(sourceId) || actor.actorId,
              },
              timestamp: new Date(),
            },
          },
        });
      } catch (logError) {
        console.error("Transfer pricing: staff activity log failed:", logError.message);
      }
    }

    const counts = [`${summary.newlyAssignedCount} newly assigned`, `${summary.overwrittenCount} replaced`];
    if (summary.unchangedCount) counts.push(`${summary.unchangedCount} already the same`);
    if (summary.skippedExistingCount) counts.push(`${summary.skippedExistingCount} existing kept`);
    const messageParts = [`${summary.totalSaved} price(s) saved for ${summary.totalTargets} franchisee(s) (${counts.join(", ")})`];
    if (summary.raisedDownlineCount) messageParts.push(`${summary.raisedDownlineCount} downline price(s) raised to match`);
    if (summary.failedCount) messageParts.push(`${summary.failedCount} item(s) not copied`);

    return res.status(200).json({
      success: true,
      message: messageParts.join(". ") + ".",
      ...summary,
    });
  } catch (error) {
    if (error instanceof PricingRuleError) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error("Error transferring prices:", error);
    return res.status(500).json({ success: false, message: "Failed to transfer prices.", error: error.message });
  }
});

export {
  assignTestPrice,
  getAssignedTests,
  getAssignedPanels,
  getAssignedPackages,
  listCommission,
  getLedger,
  getLedgerSummary,
  totalCommission,
  accountSummary,
  getLedgerEntries,
  assignSingleTestPrice,
  getBusinessAnalytics,
  getFranchiseeDoctorsLabs,
  getTransferPricingFranchisees,
  getTransferSourcePrices,
  getTransferTargetStates,
  transferTestPrices,
};
