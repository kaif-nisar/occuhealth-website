import mongoose from "mongoose";
import { testSchema } from "../models/newTest.model.js";
import { addPannel } from "../models/AddPannel.model.js";
import { Package } from "../models/addPackage.model.js";

// A booking whose longest test takes more than one day is a "long TAT" case:
// All Cases offers a one-click move to Process for it.
export const LONG_TAT_THRESHOLD_HOURS = 24;

const MAX_LONG_ITEMS = 5;
const LONG_TAT_ID_CACHE_MS = 60 * 1000;

const UNIT_HOURS = [
    [/^(?:minutes?|mins?)$/, 1 / 60],
    [/^(?:hours?|hrs?|h)$/, 1],
    [/^(?:(?:working|business)\s*days?|days?|d)$/, 24],
    [/^(?:weeks?|wks?|w)$/, 24 * 7],
    [/^(?:months?|mo)$/, 24 * 30],
];

const NUMBER_WITH_UNIT = /(\d+(?:\.\d+)?)(?:\s*(?:-|–|to|\/)\s*(\d+(?:\.\d+)?))?\s*(?:st|nd|rd|th)?\s*(minutes?|mins?|hours?|hrs?|h|(?:working|business)\s*days?|days?|d|weeks?|wks?|w|months?|mo)?\b/g;

function unitToHours(unit) {
    const clean = String(unit || "").trim().toLowerCase();
    if (!clean) return null;
    const match = UNIT_HOURS.find(([pattern]) => pattern.test(clean));
    return match ? match[1] : null;
}

/**
 * Converts a free-text TAT ("2 Hours", "Same Day", "3-4 days", "48 hrs",
 * "1 week") to hours. Ranges use their upper bound, since that is how long the
 * result may take. A bare number is read as hours. Returns null when the text
 * gives no usable duration.
 */
export function parseTatToHours(value) {
    const text = String(value ?? "").trim().toLowerCase();
    if (!text) return null;

    let best = null;
    let bareNumber = null;

    for (const match of text.matchAll(NUMBER_WITH_UNIT)) {
        const upper = Number(match[2] ?? match[1]);
        if (!Number.isFinite(upper)) continue;
        const perUnit = unitToHours(match[3]);
        if (perUnit === null) {
            if (bareNumber === null || upper > bareNumber) bareNumber = upper;
            continue;
        }
        const hours = upper * perUnit;
        if (best === null || hours > best) best = hours;
    }
    if (best !== null) return best;

    if (/\b(?:next\s*day|tomorrow|overnight)\b/.test(text)) return 24;
    if (/\b(?:same\s*day|today|immediate|urgent|stat)\b/.test(text)) return 12;
    if (/\bweeks?\b/.test(text)) return 24 * 7;
    if (/\bmonths?\b/.test(text)) return 24 * 30;
    if (/\bdays?\b/.test(text)) return 24;

    return bareNumber;
}

export function isLongTatHours(hours) {
    return Number.isFinite(hours) && hours > LONG_TAT_THRESHOLD_HOURS;
}

function toObjectIdList(values) {
    const unique = new Set();
    values.forEach((value) => {
        const raw = value && typeof value === "object" && value._id ? value._id : value;
        const id = String(raw || "");
        if (mongoose.Types.ObjectId.isValid(id)) unique.add(id);
    });
    return [...unique].map((id) => new mongoose.Types.ObjectId(id));
}

function tenantCatalogScope(tenantId) {
    // Base catalogue items (created by super admin) carry no tenantId.
    return tenantId ? { $or: [{ tenantId }, { tenantId: null }] } : {};
}

function pickLonger(current, candidate) {
    if (!candidate || !Number.isFinite(candidate.hours)) return current;
    if (!current || candidate.hours > current.hours) return candidate;
    return current;
}

/**
 * Adds `tatInfo` to each booking (needs `tableData.ids` and
 * `tableData.testName`):
 *   { maxHours, maxTat, isLong, longItems: [{ name, tat, hours, viaTest }] }
 * A panel or package takes the longest TAT among its member tests.
 */
export async function attachBookingTatInfo(bookings = []) {
    if (!Array.isArray(bookings) || bookings.length === 0) return bookings;

    const refsByKind = { testSchema: [], addPannel: [], Package: [] };
    bookings.forEach((booking) => {
        (booking?.tableData || []).forEach((row) => {
            (row?.ids || []).forEach((ref) => {
                if (refsByKind[ref?.collectionName]) refsByKind[ref.collectionName].push(ref.id);
            });
        });
    });

    const packageIds = toObjectIdList(refsByKind.Package);
    const packages = packageIds.length
        ? await Package.find({ _id: { $in: packageIds } }).select("packageName testIds pannelIds").lean()
        : [];

    const panelIds = toObjectIdList([
        ...refsByKind.addPannel,
        ...packages.flatMap((pkg) => pkg.pannelIds || []),
    ]);
    const panels = panelIds.length
        ? await addPannel.find({ _id: { $in: panelIds } }).select("name testsId").lean()
        : [];

    const testIds = toObjectIdList([
        ...refsByKind.testSchema,
        ...panels.flatMap((panel) => panel.testsId || []),
        ...packages.flatMap((pkg) => pkg.testIds || []),
    ]);
    const tests = testIds.length
        ? await testSchema.find({ _id: { $in: testIds } }).select("Name tat").lean()
        : [];

    const testTat = new Map();
    tests.forEach((test) => {
        const tat = String(test.tat || "").trim();
        const hours = parseTatToHours(tat);
        if (hours !== null) testTat.set(String(test._id), { hours, tat, testName: test.Name || "" });
    });

    const longestOfTests = (ids = []) =>
        ids.reduce((longest, id) => pickLonger(longest, testTat.get(String(id))), null);

    const panelTat = new Map();
    panels.forEach((panel) => {
        panelTat.set(String(panel._id), { name: panel.name || "", longest: longestOfTests(panel.testsId) });
    });

    const packageTat = new Map();
    packages.forEach((pkg) => {
        let longest = longestOfTests(pkg.testIds);
        (pkg.pannelIds || []).forEach((id) => {
            longest = pickLonger(longest, panelTat.get(String(id))?.longest);
        });
        packageTat.set(String(pkg._id), { name: pkg.packageName || "", longest });
    });

    bookings.forEach((booking) => {
        const items = new Map();
        (booking?.tableData || []).forEach((row) => {
            (row?.ids || []).forEach((ref) => {
                const id = String(ref?.id || "");
                const key = `${ref?.collectionName}_${id}`;
                if (!id || items.has(key)) return;

                let name = "";
                let longest = null;
                if (ref.collectionName === "testSchema") {
                    longest = testTat.get(id) || null;
                    name = longest?.testName || "";
                } else if (ref.collectionName === "addPannel") {
                    ({ name, longest } = panelTat.get(id) || {});
                } else if (ref.collectionName === "Package") {
                    ({ name, longest } = packageTat.get(id) || {});
                }
                if (!longest) return;

                items.set(key, {
                    name: name || longest.testName || "",
                    tat: longest.tat,
                    hours: longest.hours,
                    viaTest: longest.testName && longest.testName !== name ? longest.testName : "",
                });
            });
        });

        const ranked = [...items.values()].sort((left, right) => right.hours - left.hours);
        const top = ranked[0] || null;
        booking.tatInfo = {
            maxHours: top ? top.hours : null,
            maxTat: top ? top.tat : "",
            isLong: Boolean(top && isLongTatHours(top.hours)),
            longItems: ranked.filter((item) => isLongTatHours(item.hours)).slice(0, MAX_LONG_ITEMS),
        };
    });

    return bookings;
}

const longTatIdCache = new Map();

/**
 * Ids of every test, panel and package (in this tenant's catalogue) whose TAT
 * is longer than one day, as ObjectIds ready for a `tableData.ids.id` match.
 * Cached briefly per tenant: TAT values change rarely.
 */
export async function getLongTatCatalogIds(tenantId) {
    const cacheKey = String(tenantId || "global");
    const cached = longTatIdCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.ids;

    const scope = tenantCatalogScope(tenantId);
    const tests = await testSchema
        .find({ ...scope, tat: { $exists: true, $nin: [null, ""] } })
        .select("_id tat")
        .lean();
    const longTestIds = tests
        .filter((test) => isLongTatHours(parseTatToHours(test.tat)))
        .map((test) => test._id);

    let longPanelIds = [];
    let longPackageIds = [];
    if (longTestIds.length) {
        longPanelIds = (await addPannel
            .find({ ...scope, testsId: { $in: longTestIds } })
            .select("_id")
            .lean()).map((panel) => panel._id);

        const packageMatch = [{ testIds: { $in: longTestIds } }];
        if (longPanelIds.length) packageMatch.push({ pannelIds: { $in: longPanelIds } });
        longPackageIds = (await Package
            .find({ $and: [scope, { $or: packageMatch }] })
            .select("_id")
            .lean()).map((pkg) => pkg._id);
    }

    const ids = [...longTestIds, ...longPanelIds, ...longPackageIds];
    longTatIdCache.set(cacheKey, { ids, expiresAt: Date.now() + LONG_TAT_ID_CACHE_MS });
    return ids;
}
