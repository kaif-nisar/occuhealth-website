import { asyncHandler } from "../utils/asyncHandler.js"
import { ApiError } from "../utils/apiError.js";
import { newBooking } from "../models/NewBooking.model.js"
import { ApiResponse } from "../utils/ApiResponse.js";
import { uploadOnCloudinary } from "../utils/cloudinary.js";
import { testSchema } from "../models/newTest.model.js";
import { User } from "../models/user.model.js";
import { addPannel } from "../models/AddPannel.model.js";
import { Package } from "../models/addPackage.model.js";
import { Ledger } from "../models/ledger.model.js";
import { acceptedBarcode } from "../models/samples.model.js";
import mongoose from "mongoose";
import crypto from "crypto";
import { Conversation } from "../models/message.model.js";
import { bookedTestsresult } from "../models/Testvalues.model.js";
import { reports } from "../models/reportData.model.js";
import { lisdata } from "../models/lismodel.js";
import { Target } from "../models/target.model.js";
import { Counter, categorydb } from "../models/category.model.js";
import { customization } from "../models/printsetting.model.js";
import { transitionBookingStatus, enqueueStatusDeliveries } from "../services/bookingStatus.service.js";
import { processBookingFinancials, completeBookingFinancials } from "../services/bookingFinance.service.js";
import { attachBookingTatInfo, getLongTatCatalogIds } from "../services/bookingTat.service.js";

const BOOKING_LIST_PROJECTION = "bookingId date time patientName patientPhone gender year doctorName labName franchisee status total createdAt updatedAt createdBy createdbyuser tableData.testName tableData.typeOfSample tableData.barcodeId savedDoctor savedLab isreportready printAudit actionAudit signOffAudit signedBy signedAt isSignedOff";
const LAB_REPORT_TEST_SELECT = "order Name Short_name category parameters sampleType method instrument interpretation isDocumentedTest";
const LAB_REPORT_PANEL_SELECT = "order name category testsId interpretation sample_types hideInterpretation hideMethodInstrument";
const BOOKING_ATTACHMENT_FORMAT = "bookingAttachments";
const PARTIALLY_COMPLETED_STATUS = "Partially Completed";
function getBookingActorId(user) {
    return user?.role === "staff" ? user.parentUser : user?._id;
}

function isAdminActor(user) {
    const role = user?.role?.toLowerCase();
    const parentRole = user?.parentRole?.toLowerCase();
    return role === "admin" || role === "superadmin" || (role === "staff" && (parentRole === "admin" || parentRole === "superadmin"));
}

function sameObjectId(left, right) {
    return Boolean(left && right && String(left) === String(right));
}

// Values that match a booking's `createdBy` for the given id. Bookings normally
// store an ObjectId, but legacy rows may hold the id as a string, so both forms
// are matched. An empty list (unknown id) matches nothing — fail closed.
function toCreatedByMatchValues(id) {
    const raw = id && typeof id === "object" && id._id ? id._id : id;
    if (!raw) return [];
    const idString = String(raw);
    return mongoose.Types.ObjectId.isValid(idString)
        ? [new mongoose.Types.ObjectId(idString), idString]
        : [idString];
}

// `createdBy` values owned by the caller's portal (staff act for their parent).
function getActorCreatedByValues(user) {
    return toCreatedByMatchValues(getBookingActorId(user));
}

function normalizeSampleType(value) {
    return String(value || "").trim().toLowerCase();
}

// A test stores one sample type (possibly comma separated), a panel stores an
// array of them. Returns the normalized list either way.
function toSampleTypeList(value) {
    const values = Array.isArray(value) ? value : String(value ?? "").split(",");
    return values.map(normalizeSampleType).filter(Boolean);
}

function canEditBookingCompletely(user, booking) {
    return sameObjectId(booking?.createdBy, getBookingActorId(user));
}

async function findAssignedBookingItem(model, itemId, tenantId, actorId, allowAdminBasePrice = false) {
    if (!mongoose.isValidObjectId(itemId)) return null;

    // Some legacy/base catalogue documents have no tenantId. They are still
    // valid for a portal when that portal has an explicit assignedPrices entry.
    // Do not make tenantId the only source of truth for assigned catalogue data.
    const item = await model.findOne({ _id: itemId }).lean();
    if (!item) return null;

    const assignment = Array.isArray(item.assignedPrices)
        ? item.assignedPrices.find((price) => sameObjectId(price?.userId, actorId))
        : null;
    const belongsToTenant = sameObjectId(item.tenantId, tenantId);

    if (!assignment && !belongsToTenant) return null;
    if (!assignment && !allowAdminBasePrice) return null;

    return {
        item,
        price: assignment?.price ?? Number(item.Price ?? item.price ?? item.packageFee ?? 0),
    };
}
const BOOKING_STATUS_ALIAS_MAP = {
    booked: ["booked", "Booked"],
    pending: ["pending", "Pending"],
    process: ["Process", "process", "In Process", "in process", "Processing", "processing"],
    "in process": ["Process", "process", "In Process", "in process", "Processing", "processing"],
    processing: ["Process", "process", "In Process", "in process", "Processing", "processing"],
    completed: ["completed", "Completed"],
    "partially completed": ["Partially Completed", "partial completed", "partial", "partially ready"],
    "partial completed": ["Partially Completed", "partial completed", "partial", "partially ready"],
    partial: ["Partially Completed", "partial completed", "partial", "partially ready"],
    "partially ready": ["Partially Completed", "partial completed", "partial", "partially ready"],
    hold: ["Hold", "hold", "On Hold", "on hold"],
    "on hold": ["On Hold", "on hold", "Hold", "hold"],
    clinical: ["clinical", "clinical stated", "Clinical", "Clinical Stated"],
    "clinical stated": ["clinical", "clinical stated", "Clinical", "Clinical Stated"],
    cancelled: ["cancelled", "canceled", "Cancelled", "Canceled"],
    canceled: ["cancelled", "canceled", "Cancelled", "Canceled"],
};

// ✅ "All Cases" page par ye statuses kabhi nahi dikhne chahiye.
// Regex case-insensitive hai aur aage-peeche extra spaces bhi allow karta hai,
// isliye "booked", "Booked", "BOOKED", "cancelled", "Cancelled", "canceled"
// jaisi har casing strictly hide ho jaayegi.
const ALL_CASES_HIDDEN_STATUS_REGEX = /^\s*(?:booked|cancelled|canceled)\s*$/i;

// Query condition (use inside $match) jo hidden statuses ko hamesha exclude karti hai.
function buildAllCasesHiddenStatusExclusion() {
    return {
        status: {
            $not: {
                $regex: ALL_CASES_HIDDEN_STATUS_REGEX.source,
                $options: "i",
            },
        },
    };
}

const normalizeReportText = (value) => String(value ?? "").trim();

function expandBookingStatusFilters(statusFilter = "") {
    const rawFilters = Array.isArray(statusFilter)
        ? statusFilter
        : String(statusFilter)
            .split(/[,|;]/)
            .map((value) => value.trim())
            .filter(Boolean);

    const expandedFilters = [];

    rawFilters.forEach((value) => {
        const normalized = value.toLowerCase();
        const aliases = BOOKING_STATUS_ALIAS_MAP[normalized] || [value];
        aliases.forEach((alias) => {
            const normalizedAlias = String(alias || "").trim();
            if (normalizedAlias) {
                expandedFilters.push(normalizedAlias);
            }
        });
    });

    return [...new Set(expandedFilters)];
}

function buildBookingStatusQuery(statusFilter = "") {
    const expandedFilters = expandBookingStatusFilters(statusFilter);

    if (expandedFilters.length === 0) {
        return null;
    }

    if (expandedFilters.length === 1) {
        return {
            $regex: `^${escapeRegex(expandedFilters[0])}$`,
            $options: "i",
        };
    }

    return {
        $in: expandedFilters.map((status) => new RegExp(`^${escapeRegex(status)}$`, "i")),
    };
}

const isBlankOrDotOnlyValue = (value) => {
    const normalized = normalizeReportText(value).replace(/\s+/g, "");
    return normalized === "" || /^\.+$/.test(normalized);
};

const isReportPartialFromStoredData = (reportDoc = {}) => {
    const completionMeta = reportDoc?.completionMeta || {};

    if (typeof completionMeta?.hasIncompleteRows === "boolean" || typeof completionMeta?.hasMeaningfulRows === "boolean") {
        return Boolean(completionMeta.hasIncompleteRows) || !Boolean(completionMeta.hasMeaningfulRows);
    }

    if (reportDoc?.status === PARTIALLY_COMPLETED_STATUS) {
        return true;
    }

    const sections = Array.isArray(reportDoc?.CategoryAndTest) ? reportDoc.CategoryAndTest : [];
    return sections.some((section) =>
        Array.isArray(section?.tests) &&
        section.tests.some((test) => !isBlankOrDotOnlyValue(test?.value))
    ) === false;
};

const normalizeBookingAttachment = (attachment = {}) => ({
    url: String(attachment.url || "").trim(),
    publicId: String(attachment.publicId || "").trim(),
    fileType: String(attachment.fileType || "image").toLowerCase(),
    fileName: attachment.fileName || "attachment",
    resourceType: String(attachment.resourceType || (attachment.fileType === "pdf" ? "raw" : "image")).toLowerCase(),
    mimeType: attachment.mimeType || "",
    fileExtension: String(attachment.fileExtension || "").toLowerCase(),
    order: Number(attachment.order || 0),
    uploadedAt: attachment.uploadedAt || new Date(),
});

const sortAttachmentDocs = (docs = []) => {
    return [...docs].sort((left, right) => {
        const leftHasAttachments = Array.isArray(left?.attachments) && left.attachments.length > 0 ? 1 : 0;
        const rightHasAttachments = Array.isArray(right?.attachments) && right.attachments.length > 0 ? 1 : 0;

        if (leftHasAttachments !== rightHasAttachments) {
            return rightHasAttachments - leftHasAttachments;
        }

        const leftFormatMatch = String(left?.format || "") === BOOKING_ATTACHMENT_FORMAT ? 1 : 0;
        const rightFormatMatch = String(right?.format || "") === BOOKING_ATTACHMENT_FORMAT ? 1 : 0;

        if (leftFormatMatch !== rightFormatMatch) {
            return rightFormatMatch - leftFormatMatch;
        }

        const leftTime = new Date(left?.updatedAt || left?.createdAt || 0).getTime();
        const rightTime = new Date(right?.updatedAt || right?.createdAt || 0).getTime();
        return rightTime - leftTime;
    });
};

async function attachBookingAttachments(bookings, tenantId) {
    if (!bookings.length) {
        return bookings;
    }

    const bookingIds = bookings.map((booking) => booking.bookingId);
    const attachmentDocs = await customization.find(
        {
            tenantId,
            bookingId: { $in: bookingIds },
        },
        {
            bookingId: 1,
            attachments: 1,
            format: 1,
            updatedAt: 1,
            createdAt: 1,
        }
    ).lean();

    const attachmentMap = new Map();
    const groupedDocs = new Map();

    attachmentDocs.forEach((doc) => {
        const bookingKey = String(doc?.bookingId || "").trim();
        if (!bookingKey) {
            return;
        }

        if (!groupedDocs.has(bookingKey)) {
            groupedDocs.set(bookingKey, []);
        }

        groupedDocs.get(bookingKey).push(doc);
    });

    groupedDocs.forEach((docs, bookingIdKey) => {
        const sortedDocs = sortAttachmentDocs(docs);
        const selectedDoc = sortedDocs.find((doc) => Array.isArray(doc?.attachments) && doc.attachments.length > 0);

        attachmentMap.set(
            bookingIdKey,
            (selectedDoc?.attachments || []).map(normalizeBookingAttachment)
        );
    });

    return bookings.map((booking) => ({
        ...booking,
        attachments: attachmentMap.get(String(booking.bookingId || "").trim()) || [],
    }));
}

const findbookingId = async (req, res) => {
    const randomId = req.query.randomId;
    const exists = Boolean(await newBooking.exists({
        tenantId: req.user?.tenantId?._id,
        bookingId: randomId
    }));

    return res.status(200).json({ exists });
}

const NewBookingcontroller = asyncHandler(async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const {
            barcodeId, date, time, courierName, courierId, patientName,
            year, gender, patientPhone, doctorName, labName, franchisee,
            clinicalHistory, subFranchisee, savedDoctor, userId,
            savedLab, subFranchiseeId, savedDoctorId, savedLabId, total, tableData, testIds,
            createdbyuser, discountamount, discountunit
        } = req.body;

        console.log(req.body);

        const tenantId = req.user.tenantId;
        let user;
        if (req.user.role === "staff") {
            user = req.user.parentUser;
        } else {
            user = req.user._id;
        }

        // Clean up optional IDs
        const cleanSubFranchiseeId = (!subFranchiseeId ||
            subFranchiseeId.trim() === '' ||
            subFranchiseeId === "null" ||
            subFranchiseeId === "undefined" ||
            subFranchiseeId === "-- No Franchisee Selected --" ||
            subFranchiseeId === "-- Select franchisee --") ? undefined : subFranchiseeId.trim();

        // Determine the actual account whose wallet should be debited
        let bookingUserId;
        if (req.user.role === "subFranchisee") {
            // A Sub-Franchisee portal caller is always booking for their own wallet
            bookingUserId = user;
        } else if (cleanSubFranchiseeId && mongoose.isValidObjectId(cleanSubFranchiseeId)) {
            // A parent (Franchisee / SuperFranchisee / Admin) selected a Child Sub-Franchisee
            bookingUserId = cleanSubFranchiseeId;
        } else if (userId && mongoose.isValidObjectId(userId) && (isAdminActor(req.user) || String(userId) === String(user))) {
            bookingUserId = userId;
        } else {
            bookingUserId = user;
        }

        const cleanSavedDoctorId = (!savedDoctorId ||
            savedDoctorId === "null" ||
            savedDoctorId === "undefined") ? undefined : savedDoctorId;

        const cleanSavedLabId = (!savedLabId ||
            savedLabId === "null" ||
            savedLabId === "undefined") ? undefined : savedLabId;

        const issinglelayeradmin = tenantId.modelType === "1layer" && isAdminActor(req.user);

        const parsedTotal = Number(total);

        // Parse tableData
        let tableData2 = tableData;
        if (typeof tableData === "string") {
            tableData2 = JSON.parse(tableData);
        }

        if (!Array.isArray(tableData2)) {
            console.error("Error: tableData is not an array", tableData);
            return res.status(500).json({ error: "Invalid data format" });
        }

        // Check for duplicate barcodes
        for (const element of tableData2) {
            console.log("This is an element:", element);

            const isBarcodeIdPresent = await newBooking.findOne({
                'tableData.barcodeId': element.confirmBarcodeId
            }).session(session);

            if (isBarcodeIdPresent) {
                await session.abortTransaction();
                session.endSession();
                return res.status(400).json({ message: `${element.confirmBarcodeId} barcode already present` });
            }
        }

        // Validate required fields
        if (!patientName) {
            await session.abortTransaction();
            session.endSession();
            return res.status(400).json({ message: "Patient Name is required" });
        }

        // Check if booking already exists
        const existingBooking = await newBooking.findOne({
            tenantId: tenantId._id,
            bookingId: barcodeId
        }).session(session);

        if (existingBooking) {
            await session.abortTransaction();
            session.endSession();
            return res.status(400).json({ message: 'Booking already exists' });
        }

        // Handle uploaded files
        let fileLink = null;
        if (req.files?.file?.length > 0) {
            const uploadableFilepath = req.files.file[0].path;
            fileLink = await uploadOnCloudinary(uploadableFilepath);
        }

        // Parse tableData and testIds
        let parsedTableData, parsedSelectedTestIds;
        try {
            parsedTableData = typeof tableData === "string" ? JSON.parse(tableData) : tableData;
            parsedSelectedTestIds = typeof testIds === "string" ? JSON.parse(testIds) : testIds;
        } catch (error) {
            await session.abortTransaction();
            session.endSession();
            throw new ApiError(400, "Invalid JSON format for tableData or testIds");
        }

        if (!Array.isArray(parsedSelectedTestIds)) {
            parsedSelectedTestIds = [];
        }

        // Fallback: if no explicit testIds were sent, derive them from tableData entries
        if (parsedSelectedTestIds.length === 0 && Array.isArray(parsedTableData)) {
            parsedSelectedTestIds = parsedTableData.flatMap(entry => {
                if (!Array.isArray(entry.ids)) return [];
                return entry.ids
                    .map(idInfo => idInfo && (idInfo.id || idInfo._id))
                    .filter(Boolean);
            });
        }

        // Normalize IDs and remove duplicates
        parsedSelectedTestIds = Array.from(new Set(parsedSelectedTestIds.map(id => id.toString())));
        console.log(`   Derived selected tests count: ${parsedSelectedTestIds.length}`, parsedSelectedTestIds);

        // Extract sampleBarcodeId from parsedTableData
        const sampleBarcodeId = parsedTableData.map(entry => entry.confirmBarcodeId).filter(id => id != null);

        if (sampleBarcodeId.length === 0) {
            await session.abortTransaction();
            session.endSession();
            throw new ApiError(400, "Sample Barcode IDs are missing in tableData");
        }

        const transactionId = `#CR${Date.now()}${Math.floor(Math.random() * 1000)}`;

        // ============================================================
        // Non-admin users or child sub-franchisee: Handle wallet and commission
        // ============================================================
        const isFinancialActor = !isAdminActor(req.user) || (cleanSubFranchiseeId && mongoose.isValidObjectId(cleanSubFranchiseeId));

        if (isFinancialActor) {
            const bookingUser = await User.findById(bookingUserId).session(session);
            if (!bookingUser) {
                await session.abortTransaction();
                session.endSession();
                throw new ApiError(404, "Booking user not found");
            }

            // Validate wallet balance
            const balanceAfterTransaction = bookingUser.bookingWallet - parsedTotal;
            if (balanceAfterTransaction < 0) {
                const overdraftAllowed = !!bookingUser.overdraftAllowed;
                const overdraftLimit = Number(bookingUser.overdraftLimit || 0);
                const overdraftNeeded = Math.abs(balanceAfterTransaction);

                if (!overdraftAllowed || overdraftNeeded > overdraftLimit) {
                    await session.abortTransaction();
                    session.endSession();
                    if (!overdraftAllowed) {
                        return res.status(402).json({
                            success: false,
                            message: `Insufficient Balance in wallet (₹${(bookingUser.bookingWallet || 0).toFixed(2)}). Minus booking is disabled for this account. Please recharge wallet or contact administrator.`
                        });
                    } else {
                        const availableCredit = overdraftLimit - (bookingUser.bookingWallet < 0 ? Math.abs(bookingUser.bookingWallet) : 0);
                        return res.status(402).json({
                            success: false,
                            message: `Insufficient Balance. Overdraft limit of ₹${overdraftLimit.toFixed(2)} exceeded (Available credit: ₹${Math.max(0, availableCredit).toFixed(2)}). Current wallet: ₹${(bookingUser.bookingWallet || 0).toFixed(2)}, Booking total: ₹${parsedTotal.toFixed(2)}.`
                        });
                    }
                }
            }

            let totalCommission = 0;
            const testDetailsForCurrentUser = [];
            const parentUserCache = new Map();

            // ============================================================
            // Calculate commissions ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â FIXED
            // ============================================================
            for (const item of parsedSelectedTestIds) {
                console.log(`\nÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œÃƒâ€šÃ‚Â¦ Processing test/package ID: ${item}`);

                // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ FIX: session properly pass kiya har query mein
                const testOrPackage =
                    await testSchema.findById(item).session(session) ||
                    await addPannel.findById(item).session(session) ||
                    await Package.findById(item).session(session);

                if (!testOrPackage) {
                    console.error(`ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚ÂÃƒâ€¦Ã¢â‚¬â„¢ Test/Package not found for ID: ${item}`);
                    await session.abortTransaction();
                    session.endSession();
                    throw new ApiError(404, `Test/Package with ID ${item} not found`);
                }

                console.log(`   Test name: ${testOrPackage.Name || testOrPackage.name || testOrPackage.packageName}`);

                const assignedPrices = testOrPackage.assignedPrices;
                console.log(`   Total assignedPrices entries: ${assignedPrices?.length || 0}`);
                console.log(`   assignedPrices:`, JSON.stringify(assignedPrices));

                const getAssignedPriceForUser = (userId) => {
                    const normalizedUserId = String(userId || "").trim();
                    if (!normalizedUserId || !Array.isArray(assignedPrices)) {
                        return undefined;
                    }

                    return assignedPrices.find((price) =>
                        String(price?.userId || "").trim() === normalizedUserId
                    )?.price;
                };

                let currentPrice = getAssignedPriceForUser(bookingUser._id);

                if (currentPrice === undefined || currentPrice === null) {
                    console.error(`ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚ÂÃƒâ€¦Ã¢â‚¬â„¢ BOOKING FAILED ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â No assignedPrice for booking user: ${bookingUser.username} (ID: ${bookingUser._id})`);
                    console.error(`   Reason: This user's ID is missing in the test's assignedPrices array.`);
                    console.error(`   Fix: Admin should assign a price for this user in test/package settings.`);
                    await session.abortTransaction();
                    session.endSession();
                    throw new ApiError(403, `No assigned price found for user ${bookingUser.username} on this test/package`);
                }

                console.log(`   Booking user (${bookingUser.username}) price: ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${currentPrice}`);

                testDetailsForCurrentUser.push({
                    testName: testOrPackage.name || testOrPackage.packageName || testOrPackage.Name,
                    testPrice: currentPrice,
                });

                let parentId = bookingUser.createdBy || bookingUser.parentUser;
                const startingParentId = parentId;
                let childUsername = bookingUser.username;
                let parentChainSteps = 0;

                console.log(`   Commission chain start for booking user ${bookingUser.username}: parentId=${parentId}`);

                if (!parentId) {
                    console.warn(`ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã‚Â¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã‚Â¯Ãƒâ€šÃ‚Â¸Ãƒâ€šÃ‚Â Booking user ${bookingUser.username} has no createdBy or parentUser set ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â no commission chain exists.`);
                }

                // ============================================================
                // Commission distribution loop ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â FIXED
                // ============================================================
                while (parentId) {
                    parentChainSteps += 1;
                    // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ FIX: toString() ensure kiya cache key ke liye
                    let parentUser = parentUserCache.get(parentId.toString());
                    if (!parentUser) {
                        parentUser = await User.findById(parentId).session(session);
                        if (!parentUser) {
                            console.warn(`ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã‚Â¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã‚Â¯Ãƒâ€šÃ‚Â¸Ãƒâ€šÃ‚Â Parent user not found in DB for ID: ${parentId}. Commission chain broken here.`);
                            break;
                        }
                        parentUserCache.set(parentId.toString(), parentUser);
                    }

                    console.log(`\nÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€šÃ‚Â Checking commission for: ${parentUser.username} (Role: ${parentUser.role})`);
                    console.log(`   Child price being used (currentPrice): ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${currentPrice}`);

                    const parentPrice = getAssignedPriceForUser(parentUser._id);

                    if (parentPrice === undefined || parentPrice === null) {
                        console.warn(`ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã‚Â¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã‚Â¯Ãƒâ€šÃ‚Â¸Ãƒâ€šÃ‚Â COMMISSION SKIPPED ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â No assignedPrice for: ${parentUser.username} (ID: ${parentUser._id})`);
                        console.warn(`   Reason: This user's ID is not present in assignedPrices of this test/package.`);
                        console.warn(`   Fix: Admin should assign a price for this user.`);
                        parentId = parentUser.createdBy || parentUser.parentUser;
                        continue;
                    }

                    console.log(`   ${parentUser.username}'s assignedPrice: ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${parentPrice}`);
                    const commissionForParent = currentPrice - parentPrice;
                    console.log(`   Commission = currentPrice(ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${currentPrice}) - parentPrice(ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${parentPrice}) = ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${commissionForParent}`);

                    if (commissionForParent < 0) {
                        console.warn(`ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã‚Â¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã‚Â¯Ãƒâ€šÃ‚Â¸Ãƒâ€šÃ‚Â COMMISSION SKIPPED ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â Negative commission for ${parentUser.username}`);
                        console.warn(`   Reason: parentPrice(ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${parentPrice}) > currentPrice(ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${currentPrice}). Price structure galat hai.`);
                        console.warn(`   Fix: Parent ka assigned price child se hamesha kam ya barabar hona chahiye.`);
                        parentId = parentUser.createdBy || parentUser.parentUser;
                        childUsername = parentUser.username;
                        currentPrice = parentPrice;
                        continue;
                    }

                    if (commissionForParent === 0) {
                        console.warn(`ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã‚Â¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã‚Â¯Ãƒâ€šÃ‚Â¸Ãƒâ€šÃ‚Â COMMISSION SKIPPED ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â Zero commission for ${parentUser.username}`);
                        console.warn(`   Reason: Parent aur child ka price same hai (ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${currentPrice}). Koi margin nahi.`);
                        parentId = parentUser.createdBy || parentUser.parentUser;
                        childUsername = parentUser.username;
                        currentPrice = parentPrice;
                        continue;
                    }

                    // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Valid commission ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â process karo
                    totalCommission += commissionForParent;

                    const parentLedgerEntry = new Ledger({
                        userId: parentUser._id,
                        username: parentUser.username,
                        amount: commissionForParent,
                        type: "credit",
                        transactionId,
                        description: `${barcodeId}`,
                        balanceAfterTransaction: parentUser.bookingWallet + commissionForParent,
                        receivedFrom: childUsername,
                        myAmount: currentPrice,
                        testDetails: [{
                            testName: testOrPackage.name || testOrPackage.packageName || testOrPackage.Name,
                            testPrice: currentPrice,
                            commissionAmount: commissionForParent,
                        }],
                        patientName: patientName,
                        barcodeId: sampleBarcodeId,
                        discountamount: issinglelayeradmin ? Number(discountamount) : 0,
                        discountunit: issinglelayeradmin ? Number(discountunit) : 0,
                    });

                    await parentLedgerEntry.save({ session });
                    parentUser.bookingWallet += commissionForParent;
                    await parentUser.save({ session });

                        console.log(`ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Commission credited to ${parentUser.username}: ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${commissionForParent} | New wallet: ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${parentUser.bookingWallet}`);

                    // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ FIX: Sirf tab update karo jab commission successfully process hua ho
                    parentId = parentUser.createdBy || parentUser.parentUser;
                    childUsername = parentUser.username;
                    currentPrice = parentPrice;
                }

                console.log(`\nÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œÃƒâ€¦Ã‚Â  Commission distributed for this test ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â Total so far: ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${totalCommission}`);
                console.log(`   Commission chain end for booking user ${bookingUser.username}: startingParentId=${startingParentId}, steps=${parentChainSteps}`);
            }

            // Create ledger entry for booking user (debit)
            const bookingLedgerEntry = new Ledger({
                userId: bookingUser._id,
                username: bookingUser.username,
                amount: parsedTotal,
                patientName: patientName,
                sampleBarcodeId: sampleBarcodeId,
                type: "debit",
                transactionId,
                description: balanceAfterTransaction < 0 
                    ? `Booking for ${barcodeId} (Overdraft used: ₹${Math.abs(balanceAfterTransaction).toFixed(2)})`
                    : `Booking for ${barcodeId}`,
                balanceAfterTransaction,
                testDetails: testDetailsForCurrentUser,
                discountamount: issinglelayeradmin ? Number(discountamount) : 0,
                discountunit: issinglelayeradmin ? Number(discountunit) : 0,
            });

            await bookingLedgerEntry.save({ session });

            bookingUser.bookingWallet = balanceAfterTransaction;
            await bookingUser.save({ session });
            console.log(`ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢Ãƒâ€šÃ‚Â³ Booking user ${bookingUser.username} wallet debited. New balance: ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¹${balanceAfterTransaction}`);
        }

        // ============================================================
        // Create booking object
        // ============================================================
        const effectiveSubFranchiseeId = cleanSubFranchiseeId || (req.user.role === "subFranchisee" ? user : undefined);
        const effectiveSubFranchisee = (subFranchisee && subFranchisee !== "-- Select franchisee --" && subFranchisee !== "-- No Franchisee Selected --")
            ? subFranchisee
            : (req.user.role === "subFranchisee" ? (req.user.fullName || req.user.username) : "");

        const object = {
            bookingId: barcodeId,
            date,
            time,
            courierName,
            courierId,
            patientName,
            year,
            gender,
            patientPhone,
            doctorName,
            labName,
            franchisee,
            clinicalHistory,
            file: fileLink?.url || "",
            tableData: parsedTableData.map(entry => ({
                ...entry,
                barcodeId: entry.confirmBarcodeId || entry.barcodeId,
            })),
            total: parsedTotal,
            subFranchisee: effectiveSubFranchisee,
            subFranchiseeId: effectiveSubFranchiseeId,
            savedDoctor: savedDoctor || "",
            savedDoctorId: cleanSavedDoctorId,
            savedLab: savedLab || "",
            savedLabId: cleanSavedLabId,
            discountamount: issinglelayeradmin ? Number(discountamount) : 0,
            discountunit: issinglelayeradmin ? Number(discountunit) : 0,
            createdBy: user,
            tenantId: tenantId._id,
            createdbyuser: createdbyuser || req.user.username,
            // ✅ Har nayi booking ka pehla status (pehle 'On Hold' tha) — ab 'booked'
            status: "booked"
        };

        // ============================================================
        // Admin/staff booking creation
        // ============================================================
        if (isAdminActor(req.user)) {
            const bookingUser = await User.findById(user).session(session);
            if (!bookingUser) {
                await session.abortTransaction();
                session.endSession();
                throw new ApiError(404, "Booking user not found");
            }

            const bookingLedgerEntry = new Ledger({
                userId: bookingUser._id,
                username: bookingUser.username,
                amount: parsedTotal,
                patientName: patientName,
                sampleBarcodeId: sampleBarcodeId,
                type: "debit",
                transactionId,
                description: `Booking for ${barcodeId}`,
                discountamount: issinglelayeradmin ? Number(discountamount) : 0,
                discountunit: issinglelayeradmin ? Number(discountunit) : 0,
            });

            await bookingLedgerEntry.save({ session });

            const processedPackages = new Set();

            for (const element of parsedTableData) {
                const existingBarcode = await acceptedBarcode.findOne({
                    tenantId: tenantId._id,
                    "barcodes.barcode": element.confirmBarcodeId,
                }).session(session);

                if (existingBarcode) {
                    console.log("booking already present");
                    await session.abortTransaction();
                    session.endSession();
                    return res.status(400).json({ message: "This barcode is already accepted." });
                }

                const savedbarcode = await acceptedBarcode.findOne({
                    tenantId: tenantId._id,
                    bookingId: barcodeId
                }).session(session);

                const testResults = await Promise.all(
                    element.ids.map(async obj => {
                        if (obj.collectionName === "testSchema") {
                            const doc = await testSchema.findById(obj.id).select('Name').session(session);
                            return doc ? { names: [doc.Name], objects: [obj] } : { names: [], objects: [] };
                        }

                        if (obj.collectionName === "addPannel") {
                            const doc = await addPannel.findById(obj.id).select('name').session(session);
                            return doc ? { names: [doc.name], objects: [obj] } : { names: [], objects: [] };
                        }

                        if (obj.collectionName === "Package") {
                            const packageKey = `${obj.id}_${element.typeOfSample}`;
                            if (processedPackages.has(packageKey)) {
                                return { names: [], objects: [] };
                            }
                            processedPackages.add(packageKey);

                            const doc = await Package.findById(obj.id)
                                .select('testIds pannelIds')
                                .populate('testIds pannelIds')
                                .session(session);

                            console.log("packages :", doc);
                            if (!doc) return { names: [], objects: [] };

                            const packagetestNames = [];
                            const packagetestObjects = [];
                            const packagepanelNames = [];
                            const packagepanelObjects = [];

                            const addedTestIds = new Set();
                            const addedPanelIds = new Set();

                            doc.testIds.forEach(test => {
                                if (normalizeSampleType(test.sampleType) === normalizeSampleType(element.typeOfSample) && !addedTestIds.has(test._id.toString())) {
                                    packagetestNames.push(test.Name);
                                    packagetestObjects.push({ id: test._id, collectionName: "testSchema" });
                                    addedTestIds.add(test._id.toString());
                                }
                            });

                            doc.pannelIds.forEach(panel => {
                                if ((panel.sample_types || []).some(sampleType => normalizeSampleType(sampleType) === normalizeSampleType(element.typeOfSample)) && !addedPanelIds.has(panel._id.toString())) {
                                    packagepanelNames.push(panel.name);
                                    packagepanelObjects.push({ id: panel._id, collectionName: "addPannel" });
                                    addedPanelIds.add(panel._id.toString());
                                }
                            });

                            return {
                                names: [...packagetestNames, ...packagepanelNames],
                                objects: [...packagetestObjects, ...packagepanelObjects]
                            };
                        }
                        return { names: [], objects: [] };
                    })
                );

                const allNames = testResults.flatMap(r => r.names);
                const allObjects = testResults.flatMap(r => r.objects);

                const testnames = [...new Set(allNames)];
                const testObjectsMap = new Map();
                allObjects.forEach(obj => {
                    const key = `${obj.id}_${obj.collectionName}`;
                    if (!testObjectsMap.has(key)) {
                        testObjectsMap.set(key, obj);
                    }
                });
                const testObjects = Array.from(testObjectsMap.values());

                if (savedbarcode) {
                    await acceptedBarcode.updateOne(
                        { bookingId: barcodeId },
                        {
                            $addToSet: {
                                barcodes: {
                                    barcode: element.confirmBarcodeId,
                                    testandpannelArray: testnames,
                                    sampleType: element.typeOfSample,
                                    testIds: testObjects
                                }
                            }
                        },
                        { session }
                    );
                } else {
                    const newBarcodeDocument = new acceptedBarcode({
                        tenantId: tenantId._id,
                        bookingId: barcodeId,
                        barcodes: [{
                            barcode: element.confirmBarcodeId,
                            testandpannelArray: testnames,
                            sampleType: element.typeOfSample,
                            testIds: testObjects
                        }],
                    });

                    await newBarcodeDocument.save({ session });
                }
            }

            // ✅ Admin/staff booking: Barcodes auto-accepted, set status to pending and track history
            object.status = "pending";
            object.lastAcceptedAt = new Date();
            object.statusHistory = [{
                previousStatus: "booked",
                newStatus: "pending",
                changedAt: new Date(),
                changedBy: req.user._id,
                changedByRole: req.user.role,
                reason: "Auto-accepted by admin booking"
            }];
        }

        // ============================================================
        // Create booking
        // ============================================================
        const createdBooking = await newBooking.create([object], { session });

        if (!createdBooking || createdBooking.length === 0) {
            await session.abortTransaction();
            session.endSession();
            throw new ApiError(500, "Failed to create booking");
        }

        const booking = createdBooking[0];

        // Staff activity tracking
        if (req.user.role === 'staff') {
            await User.findByIdAndUpdate(
                req.user._id,
                {
                    $push: {
                        activities: {
                            activityType: "booking",
                            details: {
                                staffId: req.user._id,
                                staffName: req.user.fullName,
                                action: `${req.user.fullName} created a new Booking`,
                                patientName: booking.patientName,
                                patientBookingId: booking._id
                            },
                            reference: {
                                model: "Booking",
                                id: booking._id
                            },
                            timestamp: new Date()
                        }
                    }
                },
                { session }
            );
        }

        // Update ledger with caseId
        const savedcaseid = await Ledger.updateMany(
            { transactionId },
            { $set: { caseId: booking._id } },
            { session }
        );

        if (!savedcaseid) {
            await session.abortTransaction();
            session.endSession();
            throw new ApiError(500, "Failed to update ledger with caseId");
        }

        // Update target achievement
        const currentMonth = new Date().toISOString().slice(0, 7);
        if (!isAdminActor(req.user)) {
            const currentTarget = await Target.findOne({
                franchiseeId: bookingUserId,
                month: currentMonth,
                tenantId: tenantId._id
            }).session(session);

            if (currentTarget) {
                await currentTarget.updateAchieved(parsedTotal, booking._id);
            } else {
                await Target.create([{
                    franchiseeId: bookingUserId,
                    fullName: req.user.fullName,
                    assignedBy: req.user._id,
                    month: currentMonth,
                    amount: 0,
                    achieved: parsedTotal,
                    tenantId: tenantId._id,
                    history: [{
                        amount: parsedTotal,
                        bookingId: booking._id,
                        description: 'Booking completed (No target set)'
                    }]
                }], { session });
            }
        }

        // Commit transaction
        await session.commitTransaction();
        session.endSession();

        res.status(201).json(new ApiResponse(200, booking, "Test booked successfully and commissions distributed"));

    } catch (err) {
        await session.abortTransaction();
        session.endSession();
        console.error("Transaction failed:", err);
        throw err;
    }
});

/**
 * ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â²ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¿ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚ÂªÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¨ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚ÂµÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â²ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€¦Ã‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â²ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°
 * ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¯ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â«ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€¦Ã‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â®ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¿ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â²ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ JSON ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚ÂªÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€¦Ã‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â®ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¿ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¨ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€¹Ã¢â‚¬Â ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€šÃ‚Â¤
 */
const bulkBookingsController = asyncHandler(async (req, res) => {
    const bookingsData = req.body;
    const tenantId = req.user.tenantId._id || req.user.tenantId;
    const fallbackCreatedBy = req.user._id;
    const createdbyuser = req.user.username;

    if (!Array.isArray(bookingsData) || bookingsData.length === 0) {
        throw new ApiError(400, "No booking data found to process.");
    }

    const successfulBookings = [];
    const failedBookings = [];
    const parentUserCache = new Map();

    for (const booking of bookingsData) {
        const session = await mongoose.startSession();
        session.startTransaction();

        try {
            const capitalizedName = String(booking.PatientName || booking.patientName || "").toUpperCase();
            const bookingId = booking.barcodeId || "OH" + Math.floor(Math.random() * 10000000000);

            // 1. Process Financials: Wallet deduction, commissions, ledger entries
            const financialResult = await processBookingFinancials({
                bookingInput: {
                    ...booking,
                    barcodeId: bookingId,
                    bookingId,
                    patientName: capitalizedName,
                    total: Number(booking.total || 0)
                },
                currentUser: req.user,
                tenantId,
                session,
                parentUserCache
            });

            const targetCreatedBy = financialResult.bookingUser?._id || fallbackCreatedBy;

            const bookingObj = {
                bookingId,
                date: booking.date || new Date().toISOString().split('T')[0],
                time: booking.time || new Date().toTimeString().split(' ')[0].substring(0, 5),
                patientName: capitalizedName,
                year: booking.year || "",
                gender: booking.gender || "Any",
                patientPhone: booking.patientPhone || "",
                doctorName: booking.doctorName || "",
                labName: booking.labName || "",
                clinicalHistory: booking.clinicalHistory || "",
                total: financialResult.parsedTotal,
                bulkUploadedResults: booking.bulkUploadedResults || [],
                tableData: booking.tableData || [],
                tenantId,
                createdBy: targetCreatedBy,
                createdbyuser,
                status: isAdminActor(req.user) ? "pending" : "booked",
                subFranchisee: booking.subFranchisee || "",
                subFranchiseeId: booking.subFranchiseeId || undefined,
                savedDoctor: booking.savedDoctor || "",
                savedDoctorId: booking.savedDoctorId || undefined,
                savedLab: booking.savedLab || "",
                savedLabId: booking.savedLabId || undefined,
                discountamount: Number(booking.discountamount || 0),
                discountunit: Number(booking.discountunit || 0),
            };

            const [created] = await newBooking.create([bookingObj], { session });

            // 2. Complete financials (link caseId, monthly Target, staff activities)
            await completeBookingFinancials({
                booking: created,
                financialResult,
                currentUser: req.user,
                tenantId,
                session
            });

            await session.commitTransaction();
            session.endSession();

            successfulBookings.push({ bookingId: created.bookingId, patientName: capitalizedName });
        } catch (error) {
            try {
                await session.abortTransaction();
            } catch (_) {}
            session.endSession();
            failedBookings.push({ 
                patient: booking.PatientName || booking.patientName || "Unknown", 
                error: error.message 
            });
        }
    }

    return res.status(200).json(
        new ApiResponse(200, { successfulBookings, failedBookings }, "Bulk booking process completed.")
    );
});

const cancelBookingController = asyncHandler(async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const { bookingId, reason } = req.body;
        const tenantId = req.user.tenantId?._id || req.user.tenantId;

        // Default reason if not provided so cancellation is never blocked
        const cancellationReason = String(reason || "").trim() || "Booking cancelled from portal";

        if (!bookingId) {
            await session.abortTransaction();
            session.endSession();
            return res.status(400).json({ message: "Booking ID is required" });
        }

        // Find the booking to cancel within this tenant
        const existingBooking = await newBooking.findOne({
            tenantId: tenantId,
            bookingId: bookingId
        }).session(session);

        if (!existingBooking) {
            await session.abortTransaction();
            session.endSession();
            return res.status(404).json({ message: 'Booking not found' });
        }

        if (existingBooking.status === "cancelled") {
            await session.abortTransaction();
            session.endSession();
            return res.status(400).json({ message: 'Booking is already cancelled' });
        }

        if (existingBooking.isreportready) {
            await session.abortTransaction();
            session.endSession();
            return res.status(400).json({ message: 'Booking cannot be cancelled because report has already been processed' });
        }

        // Permission check: Admins can cancel any booking in their tenant; non-admins only bookings they created
        if (!isAdminActor(req.user) && !canEditBookingCompletely(req.user, existingBooking)) {
            await session.abortTransaction();
            session.endSession();
            return res.status(403).json({ message: "You are not authorized to cancel this booking" });
        }

        const cancellationTransactionId = `#CNL${Date.now()}${Math.floor(Math.random() * 1000)}`;
        const sampleBarcodeId = (existingBooking.tableData || [])
            .map(entry => entry.barcodeId || entry.confirmBarcodeId)
            .filter(Boolean);

        const issinglelayeradmin = req.user.tenantId?.modelType === "1layer" && isAdminActor(req.user);

        // Find all ledger entries related to this booking (by caseId first, fallback by description/barcode)
        let relatedLedgerEntries = await Ledger.find({
            caseId: existingBooking._id
        }).session(session);

        if (relatedLedgerEntries.length === 0) {
            relatedLedgerEntries = await Ledger.find({
                $or: [
                    { description: { $regex: existingBooking.bookingId, $options: 'i' } },
                    { sampleBarcodeId: { $in: sampleBarcodeId } }
                ]
            }).session(session);
        }

        // Identify the debit entry (the original booking payment entry)
        const bookingDebitEntry = relatedLedgerEntries.find(entry => entry.type === "debit");

        // The user whose wallet was debited
        const debitedUserId = bookingDebitEntry?.userId || existingBooking.createdBy;
        const bookingUser = debitedUserId ? await User.findById(debitedUserId).session(session) : null;
        const refundAmount = Number(bookingDebitEntry?.amount ?? existingBooking.total ?? 0);

        if (bookingUser) {
            const isBookingCreatorAdmin = isAdminActor(bookingUser);

            if (!isBookingCreatorAdmin) {
                // Non-admin booking creator (Franchisee / SuperFranchisee / SubFranchisee):
                // Refund money directly to their booking wallet!
                const newBalanceForBookingUser = Number(bookingUser.bookingWallet || 0) + refundAmount;
                bookingUser.bookingWallet = newBalanceForBookingUser;
                await bookingUser.save({ session });

                // Create reversal ledger entry for booking user (credit back)
                const bookingCreditEntry = new Ledger({
                    userId: bookingUser._id,
                    username: bookingUser.username,
                    role: bookingUser.role,
                    amount: refundAmount,
                    patientName: existingBooking.patientName,
                    sampleBarcodeId: sampleBarcodeId,
                    type: "credit",
                    transactionId: cancellationTransactionId,
                    description: `Booking cancellation refund for ${bookingId} (${cancellationReason})`,
                    balanceAfterTransaction: newBalanceForBookingUser,
                    testDetails: bookingDebitEntry?.testDetails || [],
                    discountamount: issinglelayeradmin ? (bookingDebitEntry?.discountamount || 0) : 0,
                    discountunit: issinglelayeradmin ? (bookingDebitEntry?.discountunit || 0) : 0,
                    caseId: existingBooking._id
                });
                await bookingCreditEntry.save({ session });

                // Reverse monthly target achievement if target exists
                try {
                    const bookingMonth = (existingBooking.createdAt ? new Date(existingBooking.createdAt) : new Date()).toISOString().slice(0, 7);
                    const currentTarget = await Target.findOne({
                        franchiseeId: bookingUser._id,
                        month: bookingMonth,
                        tenantId: tenantId
                    }).session(session);

                    if (currentTarget) {
                        currentTarget.achieved = Math.max(0, currentTarget.achieved - refundAmount);
                        currentTarget.history.push({
                            amount: -refundAmount,
                            bookingId: existingBooking._id,
                            description: `Booking cancelled refund (${bookingId})`
                        });
                        if (currentTarget.achieved < currentTarget.amount) {
                            currentTarget.status = 'pending';
                        }
                        currentTarget.lastUpdated = new Date();
                        await currentTarget.save({ session });
                    }
                } catch (targetErr) {
                    console.warn("Target reversal warning:", targetErr.message);
                }
            } else {
                // Admin created this booking directly:
                // No wallet was debited on booking creation, but create balancing credit ledger entry
                const adminCreditEntry = new Ledger({
                    userId: bookingUser._id,
                    username: bookingUser.username,
                    role: bookingUser.role,
                    amount: refundAmount,
                    patientName: existingBooking.patientName,
                    sampleBarcodeId: sampleBarcodeId,
                    type: "credit",
                    transactionId: cancellationTransactionId,
                    description: `Admin booking cancellation reversal for ${bookingId} (${cancellationReason})`,
                    discountamount: issinglelayeradmin ? (bookingDebitEntry?.discountamount || 0) : 0,
                    discountunit: issinglelayeradmin ? (bookingDebitEntry?.discountunit || 0) : 0,
                    caseId: existingBooking._id
                });
                await adminCreditEntry.save({ session });
            }
        }

        // Process commission reversals for all parent users who received credit commissions
        const commissionEntries = relatedLedgerEntries.filter(entry =>
            entry.type === "credit" &&
            debitedUserId &&
            entry.userId.toString() !== debitedUserId.toString()
        );

        for (const commissionEntry of commissionEntries) {
            const parentUser = await User.findById(commissionEntry.userId).session(session);
            if (!parentUser) {
                console.warn(`Parent user ${commissionEntry.userId} not found during commission reversal`);
                continue;
            }

            const commissionAmount = Number(commissionEntry.amount || 0);
            if (commissionAmount <= 0) continue;

            // Deduct commission from parent user's booking wallet
            const newBalanceForParent = Number(parentUser.bookingWallet || 0) - commissionAmount;
            parentUser.bookingWallet = newBalanceForParent;
            await parentUser.save({ session });

            // Create reversal ledger entry for parent (debit back)
            const parentDebitEntry = new Ledger({
                userId: parentUser._id,
                username: parentUser.username,
                role: parentUser.role,
                amount: commissionAmount,
                type: "debit",
                transactionId: cancellationTransactionId,
                description: `Commission reversal for cancelled booking ${bookingId}`,
                balanceAfterTransaction: newBalanceForParent,
                receivedFrom: commissionEntry.receivedFrom,
                myAmount: commissionEntry.myAmount,
                testDetails: commissionEntry.testDetails,
                patientName: existingBooking.patientName,
                sampleBarcodeId: sampleBarcodeId,
                discountamount: issinglelayeradmin ? (commissionEntry.discountamount || 0) : 0,
                discountunit: issinglelayeradmin ? (commissionEntry.discountunit || 0) : 0,
                caseId: existingBooking._id
            });
            await parentDebitEntry.save({ session });
        }

        // Clean up acceptedBarcode collection regardless of who cancelled
        await acceptedBarcode.deleteMany(
            { tenantId: tenantId, bookingId: bookingId },
            { session }
        );

        // Update booking status to cancelled
        const cancellationDate = new Date();
        const previousStatus = existingBooking.status;
        existingBooking.status = "cancelled";
        if (!existingBooking.statusHistory) existingBooking.statusHistory = [];
        existingBooking.statusHistory.push({
            previousStatus,
            newStatus: "cancelled",
            reason: cancellationReason,
            changedBy: req.user._id,
            changedByRole: req.user.role,
            changedAt: cancellationDate,
            requestId: req.headers["x-request-id"] || crypto.randomUUID(),
        });
        existingBooking.cancelledAt = cancellationDate;
        existingBooking.cancelledBy = req.user._id;
        existingBooking.cancellationReason = cancellationReason;
        await existingBooking.save({ session });

        // Add activity log for staff cancellation
        if (req.user.role === 'staff') {
            await User.findByIdAndUpdate(req.user._id, {
                $push: {
                    activities: {
                        activityType: "booking_cancellation",
                        details: {
                            staffId: req.user._id,
                            staffName: req.user.fullName,
                            action: `${req.user.fullName} cancelled booking ${bookingId}`,
                            patientName: existingBooking.patientName,
                            patientBookingId: existingBooking._id
                        },
                        reference: {
                            model: "Booking",
                            id: existingBooking._id
                        },
                        timestamp: new Date()
                    }
                }
            }, { session });
        }

        // Commit transaction
        await session.commitTransaction();
        session.endSession();

        try {
            await enqueueStatusDeliveries(existingBooking, existingBooking.statusHistory[existingBooking.statusHistory.length - 1]);
        } catch (notificationError) {
            console.error("Cancellation notification enqueue failed:", notificationError.message);
        }

        return res.status(200).json(new ApiResponse(200, existingBooking, "Booking cancelled successfully, wallet refunded, and all commissions reversed."));

    } catch (err) {
        await session.abortTransaction();
        session.endSession();
        console.error("Cancellation transaction failed:", err);
        throw err;
    }
});

// ========================================
// SEARCH BOOKING API
// ========================================

const SearchBookingController = asyncHandler(async (req, res) => {
    try {
        const { bookingId, patientName } = req.body;
        const tenantId = req.user.tenantId;

        // Validate required fields
        if (!bookingId) {
            return res.status(400).json({
                success: false,
                message: 'Booking ID is required'
            });
        }

        // Build search query
        let searchQuery = {
            tenantId: tenantId._id,
            bookingId: bookingId
        };

        // Add patient name filter if provided
        if (patientName && patientName.trim()) {
            searchQuery.patientName = {
                $regex: patientName.trim(),
                $options: 'i' // Case insensitive
            };
        }

        // Find the booking with populated data
        const booking = await newBooking.findOne(searchQuery)
            .populate('createdBy', 'fullName username')
            .populate('subFranchiseeId', 'name')
            .populate('savedDoctorId', 'name')
            .populate('savedLabId', 'name');

        if (!booking) {
            return res.status(404).json({
                success: false,
                message: 'Booking not found'
            });
        }

        // Get test names for table data
        const enhancedTableData = await Promise.all(
            booking.tableData.map(async (entry) => {
                let testNames = [];

                if (entry.ids && entry.ids.length > 0) {
                    for (const idObj of entry.ids) {
                        try {
                            let testDoc = null;

                            if (idObj.collectionName === "testSchema") {
                                testDoc = await testSchema.findById(idObj.id).select('Name');
                                if (testDoc) testNames.push(testDoc.Name);
                            } else if (idObj.collectionName === "addPannel") {
                                testDoc = await addPannel.findById(idObj.id).select('name');
                                if (testDoc) testNames.push(testDoc.name);
                            } else if (idObj.collectionName === "Package") {
                                testDoc = await Package.findById(idObj.id).select('packageName');
                                if (testDoc) testNames.push(testDoc.packageName);
                            }
                        } catch (error) {
                            console.log(`Error fetching test ${idObj.id}:`, error);
                        }
                    }
                }

                return {
                    ...entry,
                    testNames: testNames,
                    barcodeId: entry.barcodeId || entry.confirmBarcodeId
                };
            })
        );

        // Prepare response data
        const bookingData = {
            _id: booking._id,
            bookingId: booking.bookingId,
            patientName: booking.patientName,
            patientPhone: booking.patientPhone,
            date: booking.date,
            time: booking.time,
            year: booking.year,
            gender: booking.gender,
            doctorName: booking.doctorName,
            labName: booking.labName,
            franchisee: booking.franchisee,
            subFranchisee: booking.subFranchisee,
            courierName: booking.courierName,
            courierId: booking.courierId,
            clinicalHistory: booking.clinicalHistory,
            total: booking.total,
            status: booking.status || 'pending',
            tableData: enhancedTableData,
            createdBy: booking.createdBy,
            createdAt: booking.createdAt,
            updatedAt: booking.updatedAt,
            cancelledAt: booking.cancelledAt,
            cancelledBy: booking.cancelledBy,
            discountamount: booking.discountamount || 0,
            discountunit: booking.discountunit || 0
        };

        res.status(200).json({
            success: true,
            message: 'Booking found successfully',
            data: bookingData
        });

    } catch (error) {
        console.error("Search booking error:", error);
        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
});

const editbookingbookedtests = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
        const {
            barcodeId, date, time, courierName, courierId, patientName,
            year, gender, patientPhone, doctorName, labName, franchisee,
            clinicalHistory, subFranchisee, savedDoctor,
            savedLab, subFranchiseeId, savedDoctorId, savedLabId, total, tableData, testIds,
            createdbyuser, discountamount, discountunit
        } = req.body;

        let userId;
        if (req.user.role === "staff") {
            userId = req.user.parentUser;
        } else {
            userId = req.user._id;
        }
        const tenantId = req.user.tenantId;
        const issinglelayeradmin = tenantId?.modelType === "1layer" && isAdminActor(req.user);

        const parsedSubFranchiseeId = subFranchiseeId === "null" ? null : subFranchiseeId;
        const parsedSavedDoctorId = savedDoctorId === "null" ? null : savedDoctorId;
        const parsedSavedLabId = savedLabId === "null" ? null : savedLabId;
        const parsedTotal = Number(total);

        let tableData2 = tableData;
        if (typeof tableData === "string") {
            tableData2 = JSON.parse(tableData);
        }

        if (!Array.isArray(tableData2)) {
            console.error("Error: tableData is not an array", tableData);
            return res.status(500).json({ error: "Invalid data format" });
        }

        // Ensure all barcodeIds are present (non-empty)
        for (const element of tableData2) {
            const barcodeValue = element.confirmBarcodeId || element.barcodeId;
            if (!barcodeValue || barcodeValue.trim() === "") {
                return res.status(400).json({
                    message: `Barcode ID is missing for sample type "${element.typeOfSample || 'Unknown'}"`
                });
            }
        }


        // Validate barcodes uniqueness (excluding current booking)
        for (const element of tableData2) {
            const isBarcodeIdPresent = await newBooking.findOne({
                bookingId: { $ne: barcodeId },
                'tableData.barcodeId': element.confirmBarcodeId
            }).session(session);

            if (isBarcodeIdPresent) {
                return res.status(400).json(`${element.confirmBarcodeId} barcode already present`);
            }
        }

        if (!patientName) {
            return res.status(400).json("Patient Name is required");
        }

        // Get existing booking
        const existingBooking = await newBooking.findOne({
            tenantId: tenantId._id,
            bookingId: barcodeId,
        }).session(session);

        if (!existingBooking) {
            throw new ApiError(404, "Booking not found");
        }

        // Test/panel/package changes are allowed only for the booking's own
        // portal. Admins may upgrade tests on any booking in their tenant.
        if (!isAdminActor(req.user) && !canEditBookingCompletely(req.user, existingBooking)) {
            throw new ApiError(403, "You cannot change tests in another portal's booking");
        }

        if (existingBooking.status === "cancelled") {
            return res.status(404).json({ message: 'Booking has been Cancelled' });
        }

        // Handle file upload
        let fileLink = null;
        if (req.files?.file?.length > 0) {
            const uploadableFilepath = req.files.file[0].path;
            fileLink = await uploadOnCloudinary(uploadableFilepath);
        }

        // Parse data
        let parsedTableData, parsedSelectedTestIds;
        try {
            parsedTableData = typeof tableData === "string" ? JSON.parse(tableData) : tableData;
            parsedSelectedTestIds = typeof testIds === "string" ? JSON.parse(testIds) : testIds;
        } catch (error) {
            throw new ApiError(400, "Invalid JSON format for tableData or testIds");
        }

        if (!Array.isArray(parsedTableData) || !Array.isArray(parsedSelectedTestIds) || parsedSelectedTestIds.length === 0) {
            throw new ApiError(400, "At least one valid test, panel or package is required");
        }

        const sampleBarcodeId = parsedTableData.map(entry => entry.confirmBarcodeId).filter(id => id != null);

        // Validate every submitted test/panel/package against the current
        // portal before doing any wallet or document update. Admin may use
        // tenant-owned base items only when editing the admin's own booking.
        const validatedItems = new Map();
        for (const itemId of parsedSelectedTestIds) {
            const assignedItem = await findAssignedBookingItem(testSchema, itemId, tenantId._id, userId, isAdminActor(req.user))
                || await findAssignedBookingItem(addPannel, itemId, tenantId._id, userId, isAdminActor(req.user))
                || await findAssignedBookingItem(Package, itemId, tenantId._id, userId, isAdminActor(req.user));

            if (!assignedItem) {
                throw new ApiError(403, `Test/Panel/Package is not available to this portal: ${itemId}`);
            }
            validatedItems.set(String(itemId), assignedItem);
        }

        // === STRICT CHECK: Duplicate Tests in SAME Barcode + TypeOfSample ===
        const existingTableData = existingBooking.tableData || [];
        const duplicateTests = [];
        const duplicateBarcodes = [];

        // Check 1: Barcode uniqueness across entire database (excluding current booking)
        for (const newEntry of parsedTableData) {
            const barcodeInOtherBooking = await newBooking.findOne({
                bookingId: { $ne: barcodeId },
                'tableData.barcodeId': newEntry.confirmBarcodeId || newEntry.barcodeId
            }).session(session);

            if (barcodeInOtherBooking) {
                duplicateBarcodes.push(newEntry.confirmBarcodeId || newEntry.barcodeId);
            }
        }

        if (duplicateBarcodes.length > 0) {
            return res.status(400).json({
                message: 'Barcode already exists in another booking',
                duplicateBarcodes: [...new Set(duplicateBarcodes)]
            });
        }

        // Check 2: Within current booking - same barcode can't have different typeOfSample
        parsedTableData.forEach(newEntry => {
            const newBarcodeId = newEntry.confirmBarcodeId || newEntry.barcodeId;
            const newTypeOfSample = newEntry.typeOfSample;

            existingTableData.forEach(existing => {
                // If same barcode but different typeOfSample
                if (existing.barcodeId === newBarcodeId && normalizeSampleType(existing.typeOfSample) !== normalizeSampleType(newTypeOfSample)) {
                    duplicateBarcodes.push(`${newBarcodeId} (Type conflict: ${existing.typeOfSample} vs ${newTypeOfSample})`);
                }
            });
        });

        if (duplicateBarcodes.length > 0) {
            return res.status(400).json({
                message: 'Same barcode cannot have different sample types',
                conflicts: [...new Set(duplicateBarcodes)]
            });
        }

        // Check 3: Duplicate tests in SAME barcode + SAME typeOfSample
        parsedTableData.forEach(newEntry => {
            const newBarcodeId = newEntry.confirmBarcodeId || newEntry.barcodeId;
            const newTypeOfSample = newEntry.typeOfSample;

            // Find exact match: same barcode AND same typeOfSample
            const matchingExisting = existingTableData.find(
                existing =>
                    existing.barcodeId === newBarcodeId &&
                    normalizeSampleType(existing.typeOfSample) === normalizeSampleType(newTypeOfSample)
            );

            if (matchingExisting) {
                // Check for duplicate test names
                if (matchingExisting.testName && newEntry.testName) {
                    const existingTestNames = matchingExisting.testName.split(',').map(t => t.trim().toLowerCase());
                    const newTestNames = newEntry.testName.split(',').map(t => t.trim().toLowerCase());

                    newTestNames.forEach(testName => {
                        if (existingTestNames.includes(testName)) {
                            duplicateTests.push(testName);
                        }
                    });
                }

                // Check for duplicate IDs (id + collectionName)
                const existingIds = matchingExisting.ids || [];
                const newIds = newEntry.ids || [];

                newIds.forEach(newId => {
                    const isDuplicate = existingIds.some(
                        existingId =>
                            existingId.id.toString() === newId.id.toString() &&
                            existingId.collectionName === newId.collectionName
                    );
                    if (isDuplicate) {
                        duplicateTests.push(`${newId.collectionName}-${newId.id}`);
                    }
                });
            }
        });

        if (duplicateTests.length > 0) {
            return res.status(400).json({
                message: 'Tests already exist in this booking',
                duplicateTests: [...new Set(duplicateTests)]
            });
        }

        // === MERGE LOGIC: Safe to proceed ===
        const mergedTableData = [...existingTableData];

        parsedTableData.forEach(newEntry => {
            const newBarcodeId = newEntry.confirmBarcodeId || newEntry.barcodeId;
            const newTypeOfSample = newEntry.typeOfSample;

            const matchingIndex = mergedTableData.findIndex(
                existing =>
                    existing.barcodeId === newBarcodeId &&
                    normalizeSampleType(existing.typeOfSample) === normalizeSampleType(newTypeOfSample)
            );

            if (matchingIndex !== -1) {
                // MERGE: Same barcode + Same typeOfSample found
                const existing = mergedTableData[matchingIndex];

                // Merge testNames (remove duplicates)
                const existingTestNames = existing.testName ? existing.testName.split(',').map(t => t.trim()) : [];
                const newTestNames = newEntry.testName ? newEntry.testName.split(',').map(t => t.trim()) : [];
                const mergedTestNames = [...new Set([...existingTestNames, ...newTestNames])];

                // Merge ids (remove duplicates)
                const existingIds = existing.ids || [];
                const newIds = newEntry.ids || [];
                const mergedIds = [...existingIds];

                newIds.forEach(newId => {
                    const isDuplicate = existingIds.some(
                        existingId =>
                            existingId.id.toString() === newId.id.toString() &&
                            existingId.collectionName === newId.collectionName
                    );
                    if (!isDuplicate) {
                        mergedIds.push(newId);
                    }
                });

                // Update existing entry
                mergedTableData[matchingIndex] = {
                    typeOfSample: newTypeOfSample,
                    barcodeId: newBarcodeId,
                    testName: mergedTestNames.join(', '),
                    ids: mergedIds
                };
            } else {
                // ADD NEW: Different barcode OR different typeOfSample
                mergedTableData.push({
                    typeOfSample: newTypeOfSample,
                    barcodeId: newBarcodeId,
                    testName: newEntry.testName || '',
                    ids: newEntry.ids || []
                });
            }
        });

        // === Wallet and Ledger Logic (Non-Admin) ===
        if (req.user.role !== "admin") {
            let bookingUserId;
            if (req.user.role === "subFranchisee") {
                bookingUserId = userId;
            } else if (parsedSubFranchiseeId && mongoose.isValidObjectId(parsedSubFranchiseeId)) {
                bookingUserId = parsedSubFranchiseeId;
            } else if (existingBooking.subFranchiseeId && mongoose.isValidObjectId(existingBooking.subFranchiseeId)) {
                bookingUserId = existingBooking.subFranchiseeId;
            } else {
                bookingUserId = userId;
            }

            const bookingUser = await User.findById(bookingUserId).session(session);
            if (!bookingUser) {
                throw new ApiError(404, "Booking user not found");
            }

            const balanceAfterTransaction = bookingUser.bookingWallet - parsedTotal;
            const testDetailsForCurrentUser = [];
            const transactionId = `#CR${Date.now()}${Math.floor(Math.random() * 1000)}`;
            const parentUserCache = new Map();

            for (const item of parsedSelectedTestIds) {
                const assignedItem = validatedItems.get(String(item));
                const testOrPackage = assignedItem.item;

                const assignedPrices = testOrPackage.assignedPrices;
                const getAssignedPriceForUser = (userId) => {
                    const normalizedUserId = String(userId || "").trim();
                    if (!normalizedUserId || !Array.isArray(assignedPrices)) {
                        return undefined;
                    }

                    return assignedPrices.find((price) =>
                        String(price?.userId || "").trim() === normalizedUserId
                    )?.price;
                };

                let currentPrice = assignedItem.price;

                if (!currentPrice) {
                    throw new ApiError(403, "No assigned price found for the current user");
                }

                testDetailsForCurrentUser.push({
                    testName: testOrPackage.name || testOrPackage.packageName || testOrPackage.Name,
                    testPrice: currentPrice,
                });

                let parentId = bookingUser.createdBy || bookingUser.parentUser;
                let childUsername = bookingUser.username;

                while (parentId) {
                    let parentUser = parentUserCache.get(parentId);
                    if (!parentUser) {
                        parentUser = await User.findById(parentId);
                        if (!parentUser) break;
                        parentUserCache.set(parentId, parentUser);
                    }

                    const parentPrice = getAssignedPriceForUser(parentUser._id);

                    if (!parentPrice) {
                        parentId = parentUser.createdBy || parentUser.parentUser;
                        continue;
                    }

                    const commissionForParent = currentPrice - parentPrice;

                    if (commissionForParent <= 0) {
                        parentId = parentUser.createdBy || parentUser.parentUser;
                        continue;
                    }

                    const parentLedgerEntry = new Ledger({
                        userId: parentUser._id,
                        username: parentUser.username,
                        amount: commissionForParent,
                        type: "credit",
                        transactionId,
                        description: `${barcodeId}`,
                        balanceAfterTransaction: parentUser.bookingWallet + commissionForParent,
                        receivedFrom: childUsername,
                        myAmount: currentPrice,
                        testDetails: [{
                            testName: testOrPackage.name || testOrPackage.packageName || testOrPackage.Name,
                            testPrice: currentPrice,
                            commissionAmount: commissionForParent,
                        }],
                        patientName: patientName,
                        barcodeId: sampleBarcodeId,
                    });

                    await parentLedgerEntry.save({ session });
                    parentUser.bookingWallet += commissionForParent;
                    await parentUser.save({ session });

                    parentId = parentUser.createdBy;
                    childUsername = parentUser.username;
                    currentPrice = parentPrice;
                }
            }

            const bookingLedgerEntry = new Ledger({
                userId: bookingUser._id,
                username: bookingUser.username,
                amount: parsedTotal,
                patientName: patientName,
                sampleBarcodeId: sampleBarcodeId,
                type: "debit",
                transactionId,
                description: `Booking for ${barcodeId}`,
                balanceAfterTransaction,
                testDetails: testDetailsForCurrentUser,
            });

            await bookingLedgerEntry.save({ session });
            bookingUser.bookingWallet = balanceAfterTransaction;
            await bookingUser.save({ session });
        }

        // === Sample acceptance state (per barcode) ===
        // Acceptance is a per-barcode action done from the Samples page. Editing /
        // upgrading a booking must NOT accept barcodes that were never accepted.
        // Only an admin's own booking auto-accepts (same as at booking creation),
        // and then only for barcodes that are newly added by this edit.
        const existingAcceptedDoc = await acceptedBarcode.findOne({
            bookingId: barcodeId,
        }).select("barcodes").session(session).lean();

        const normalizeBarcodeKey = (value) => String(value || "").trim();
        const previouslyAcceptedBarcodes = new Set(
            (existingAcceptedDoc?.barcodes || [])
                .map((entry) => normalizeBarcodeKey(entry?.barcode))
                .filter(Boolean)
        );
        const existingBookingBarcodes = new Set(
            existingTableData
                .map((row) => normalizeBarcodeKey(row?.barcodeId || row?.confirmBarcodeId))
                .filter(Boolean)
        );
        const shouldRebuildAcceptedBarcodes = isAdminActor(req.user) || canEditBookingCompletely(req.user, existingBooking);
        const autoAcceptNewBarcodes = isAdminActor(req.user) && canEditBookingCompletely(req.user, existingBooking);
        const isBarcodeAcceptedAfterEdit = (barcodeValue) => {
            const key = normalizeBarcodeKey(barcodeValue);
            if (!key) return false;
            if (previouslyAcceptedBarcodes.has(key)) return true;
            return autoAcceptNewBarcodes && !existingBookingBarcodes.has(key);
        };
        const willHaveAcceptedBarcodes = shouldRebuildAcceptedBarcodes
            ? mergedTableData.some((row) => isBarcodeAcceptedAfterEdit(row?.barcodeId || row?.confirmBarcodeId))
            : previouslyAcceptedBarcodes.size > 0;
        // A barcode auto-accepted by this edit is a fresh acceptance: it moves
        // the booking to the top of All Cases. Re-saving barcodes that were
        // already accepted does not.
        const acceptsNewBarcodes = shouldRebuildAcceptedBarcodes && mergedTableData.some((row) => {
            const key = normalizeBarcodeKey(row?.barcodeId || row?.confirmBarcodeId);
            return Boolean(key) && !previouslyAcceptedBarcodes.has(key) && isBarcodeAcceptedAfterEdit(key);
        });

        // A booking whose samples are still awaiting acceptance must stay out of
        // All Cases; otherwise move it to "pending" (re-opens completed reports
        // for the newly added tests, as before).
        const existingStatusLower = String(existingBooking.status || "").trim().toLowerCase();
        const isPreAcceptanceStatus = ["", "booked", "hold", "clinical"].includes(existingStatusLower);
        const nextBookingStatus = (!willHaveAcceptedBarcodes && isPreAcceptanceStatus)
            ? (existingBooking.status || "booked")
            : "pending";

        // === Update Booking Document ===
        const updateObject = {
            date,
            time,
            courierName,
            courierId,
            patientName,
            year,
            gender,
            patientPhone,
            doctorName,
            labName,
            franchisee,
            clinicalHistory,
            file: fileLink?.url || existingBooking.file,
            tableData: mergedTableData, // Use merged data
            total: existingBooking.total + parsedTotal, // Add to existing total
            status: nextBookingStatus,
            isreportready: false,
            subFranchisee: subFranchisee || existingBooking.subFranchisee || "",
            subFranchiseeId: (parsedSubFranchiseeId !== undefined && parsedSubFranchiseeId !== null) ? parsedSubFranchiseeId : existingBooking.subFranchiseeId,
            savedDoctor: savedDoctor || existingBooking.savedDoctor || "",
            savedDoctorId: (parsedSavedDoctorId !== undefined && parsedSavedDoctorId !== null) ? parsedSavedDoctorId : existingBooking.savedDoctorId,
            savedLab: savedLab || existingBooking.savedLab || "",
            savedLabId: (parsedSavedLabId !== undefined && parsedSavedLabId !== null) ? parsedSavedLabId : existingBooking.savedLabId,
            discountamount: (issinglelayeradmin && discountamount !== undefined && discountamount !== null && discountamount !== "" && !isNaN(Number(discountamount))) ? Number(discountamount) : (existingBooking.discountamount || 0),
            discountunit: (issinglelayeradmin && discountunit !== undefined && discountunit !== null && discountunit !== "" && !isNaN(Number(discountunit))) ? Number(discountunit) : (existingBooking.discountunit || 0),
            createdbyuser: createdbyuser || existingBooking.createdbyuser,
        };
        if (acceptsNewBarcodes) {
            updateObject.lastAcceptedAt = new Date();
        }

        const updatedDoc = await newBooking.findOneAndUpdate(
            {
                tenantId: tenantId._id,
                bookingId: barcodeId
            },
            { $set: updateObject },
            { new: true, session }
        );

        if (!updatedDoc) {
            throw new ApiError(404, "Failed to update booking");
        }

        // === Update acceptedBarcode ===
        // Rebuild from mergedTableData (existing + newly added tests) so the
        // acceptedBarcode collection stays in sync with the booking and no
        // previously accepted barcode is lost when tests are upgraded.
        // All operations use the transaction session so a rollback also
        // restores the acceptedBarcode collection.
        // Only barcodes that were already accepted (or newly added to an admin's
        // own booking) are written back - un-accepted barcodes stay un-accepted.
        if (shouldRebuildAcceptedBarcodes) {
            await acceptedBarcode.findOneAndDelete({
                bookingId: barcodeId,
            }, { session });

            for (const element of mergedTableData) {
                const barcodeValue = element.barcodeId || element.confirmBarcodeId;
                if (!barcodeValue) continue;
                if (!isBarcodeAcceptedAfterEdit(barcodeValue)) continue;

                const testResults = await Promise.all(
                    element.ids.map(async obj => {
                        if (obj.collectionName === "testSchema") {
                            const doc = await testSchema.findById(obj.id).select('Name').session(session);
                            return doc ? { names: [doc.Name], objects: [obj] } : { names: [], objects: [] };
                        }
                        if (obj.collectionName === "addPannel") {
                            const doc = await addPannel.findById(obj.id).select('name').session(session);
                            return doc ? { names: [doc.name], objects: [obj] } : { names: [], objects: [] };
                        }
                        if (obj.collectionName === "Package") {
                            const doc = await Package.findById(obj.id)
                                .select('testIds pannelIds')
                                .populate('testIds pannelIds')
                                .session(session);

                            if (!doc) return { names: [], objects: [] };

                            const packageTestNames = [];
                            const packageTestObjects = [];
                            const packagePanelNames = [];
                            const packagePanelObjects = [];

                            doc.testIds.forEach(test => {
                                if (normalizeSampleType(test.sampleType) === normalizeSampleType(element.typeOfSample)) {
                                    packageTestNames.push(test.Name);
                                    packageTestObjects.push({ id: test._id, collectionName: "testSchema" });
                                }
                            });

                            doc.pannelIds.forEach(panel => {
                                if ((panel.sample_types || []).some(sampleType => normalizeSampleType(sampleType) === normalizeSampleType(element.typeOfSample))) {
                                    packagePanelNames.push(panel.name);
                                    packagePanelObjects.push({ id: panel._id, collectionName: "addPannel" });
                                }
                            });

                            return {
                                names: [...packageTestNames, ...packagePanelNames],
                                objects: [...packageTestObjects, ...packagePanelObjects]
                            };
                        }
                        return { names: [], objects: [] };
                    })
                );

                const testnames = testResults.flatMap(r => r.names);
                const testObjects = testResults.flatMap(r => r.objects);

                const existingBarcode = await acceptedBarcode.findOne({
                    bookingId: { $ne: barcodeId },
                    "barcodes.barcode": barcodeValue,
                }).session(session);

                if (existingBarcode) {
                    return res.status(400).json({ message: "This barcode is already accepted." });
                }

                const savedbarcode = await acceptedBarcode.findOne({ bookingId: barcodeId }).session(session);

                if (savedbarcode) {
                    await acceptedBarcode.updateOne(
                        { bookingId: barcodeId },
                        {
                            $addToSet: {
                                barcodes: {
                                    barcode: barcodeValue,
                                    testandpannelArray: testnames,
                                    sampleType: element.typeOfSample,
                                    testIds: testObjects
                                }
                            }
                        },
                        { session }
                    );
                } else {
                    const newBarcodeDocument = new acceptedBarcode({
                        tenantId: tenantId._id,
                        bookingId: barcodeId,
                        barcodes: [{
                            barcode: barcodeValue,
                            testandpannelArray: testnames,
                            sampleType: element.typeOfSample,
                            testIds: testObjects
                        }],
                    });
                    await newBarcodeDocument.save({ session });
                }
            }
        }

        if (req.user.role === 'staff') {
            await User.findByIdAndUpdate(req.user._id, {
                $push: {
                    activities: {
                        activityType: "other",
                        details: {
                            staffId: req.user._id,
                            staffName: req.user.fullName,
                            action: `${req.user.fullName} edited booked tests in a booking`,
                            bookingName: updatedDoc.patientName,
                            bookingId: updatedDoc.bookingId,

                        },
                        reference: {
                            model: "Booking",
                            id: updatedDoc._id
                        },
                        timestamp: new Date()
                    }
                }
            });
        }

        // Commit transaction

        await session.commitTransaction();
        session.endSession();

        res.status(200).json(new ApiResponse(200, updatedDoc, "Test edited successfully and commissions distributed"));

    } catch (err) {
        await session.abortTransaction();
        session.endSession();
        console.error("Transaction failed:", err);
        return res.status(err.statusCode || 500).json({
            message: err.message || "Failed to edit booked tests",
            error: err.message
        });
    }
}

const editBookingBarcodes = async (req, res) => {
    try {
        const { tableData, id } = req.body;
        let userId;
        if (req.user.role === 'staff') {
            userId = req.user.parentUser;
        } else {
            userId = req.user._id;
        }

        // Validate input
        if (!id || !Array.isArray(tableData) || tableData.length === 0) {
            return res.status(400).json({ message: "Invalid input or empty tableData" });
        }

        const tenantId = req.user.tenantId?._id || req.user.tenantId;

        // Fetch the document
        const booking = await newBooking.findOne({
            _id: id,
            tenantId: tenantId,
        });

        if (!booking) {
            return res.status(404).json({ message: "Booking not found" });
        }

        if (booking.status === "cancelled") {
            return res.status(400).json({ message: "Cannot edit barcodes of a cancelled booking" });
        }

        if (booking.isreportready) {
            return res.status(400).json({ message: "Cannot edit barcodes because report has already been generated" });
        }

        if (!isAdminActor(req.user) && !canEditBookingCompletely(req.user, booking)) {
            return res.status(403).json({ message: "You cannot change barcodes in another portal's booking" });
        }

        // Validate incoming barcodes: non-empty, and unique across different sample types
        const seenBarcodes = new Map();
        for (const element of tableData) {
            const barcodeVal = String(element.barcodeId || "").trim();
            const sampleType = String(element.typeOfSample || "").trim().toLowerCase();

            if (!barcodeVal) {
                return res.status(400).json({ message: `Barcode ID is required for sample "${element.typeOfSample || 'Sample'}"` });
            }

            if (seenBarcodes.has(barcodeVal) && seenBarcodes.get(barcodeVal) !== sampleType) {
                return res.status(400).json({ message: `Duplicate barcode "${barcodeVal}" entered for different sample types` });
            }
            seenBarcodes.set(barcodeVal, sampleType);

            // Check if barcode is used in another booking in the same tenant
            const barcodepresent = await newBooking.findOne({
                tenantId: tenantId,
                "tableData.barcodeId": barcodeVal,
                _id: { $ne: id }
            });

            if (barcodepresent) {
                return res.status(402).json({ message: `Barcode "${barcodeVal}" is already present in another booking (${barcodepresent.bookingId})` });
            }
        }

        // Capture old barcodes for acceptedBarcode sync
        const oldBarcodeBySample = new Map();
        (booking.tableData || []).forEach((entry) => {
            if (entry.typeOfSample && entry.barcodeId) {
                oldBarcodeBySample.set(
                    String(entry.typeOfSample).trim().toLowerCase(),
                    entry.barcodeId
                );
            }
        });

        // Safely update barcodeIds in existing booking tableData
        tableData.forEach((element, index) => {
            const newBarcode = String(element.barcodeId || "").trim();
            if (booking.tableData[index]) {
                booking.tableData[index].barcodeId = newBarcode;
            } else {
                const match = booking.tableData.find(t =>
                    String(t._id || '') === String(element._id || '') ||
                    String(t.typeOfSample || '').trim().toLowerCase() === String(element.typeOfSample || '').trim().toLowerCase()
                );
                if (match) {
                    match.barcodeId = newBarcode;
                }
            }
        });

        booking.markModified('tableData');
        await booking.save();

        // Sync the acceptedBarcode collection
        const acceptedBarcodeDoc = await acceptedBarcode.findOne({
            tenantId: tenantId,
            bookingId: booking.bookingId
        });

        if (acceptedBarcodeDoc) {
            for (const element of booking.tableData) {
                const sampleType = String(element.typeOfSample || "").trim().toLowerCase();
                const newBarcode = String(element.barcodeId || "").trim();
                if (!sampleType || !newBarcode) continue;

                const barcodeEntry = (acceptedBarcodeDoc.barcodes || []).find((entry) => {
                    const entrySample = String(entry.sampleType || "").trim().toLowerCase();
                    if (entrySample === sampleType) return true;
                    return String(entry.barcode || "") === oldBarcodeBySample.get(sampleType);
                });

                if (barcodeEntry) {
                    barcodeEntry.barcode = newBarcode;
                }
            }
            acceptedBarcodeDoc.markModified('barcodes');
            await acceptedBarcodeDoc.save();
        }

        if (req.user.role === 'staff') {
            await User.findByIdAndUpdate(req.user._id, {
                $push: {
                    activities: {
                        activityType: "other",
                        details: {
                            staffId: req.user._id,
                            staffName: req.user.fullName,
                            action: `${req.user.fullName} updated barcodes in booking ${booking.bookingId}`,
                            bookingName: booking.patientName,
                            bookingId: booking.bookingId,
                        },
                        reference: {
                            model: "Booking",
                            id: booking._id
                        },
                        timestamp: new Date()
                    }
                }
            });
        }

        res.status(200).json({ message: "Barcodes updated successfully", booking });

    } catch (error) {
        console.error("Error updating barcodes:", error);
        res.status(500).json({ message: "Something went wrong" });
    }
};


const allBookingsController = asyncHandler(async (req, res) => {

    const tenantId = req.user.tenantId._id;
    let userId;
    if (req.user.role === 'staff') {
        userId = req.user.parentUser
    } else {
        userId = req.user._id
    }


    const lastBookingDetails = await newBooking.findOne({
        tenantId: tenantId,
        createdBy: userId
    }).sort({ createdAt: -1 })

    if (!lastBookingDetails) {
        return res.status(200).json({ message: "not found", status: "empty" });
    }

    return res.status(200).json(lastBookingDetails);
})

const getAllBookingsController = asyncHandler(async (req, res) => {
    const pageNumber = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limitNumber = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    const {
        regNo,
        patientName,
        gender,
        patientPhone,
        labName,
        status,
        franchisee,
        barcode,
        doctorName,
        testName,
        search,
        fromDate,
        toDate,
        longTat,
        sortBy
    } = req.body || {};

    const skip = (pageNumber - 1) * limitNumber;

    // Multi-layer tenants (2 / 3 / 4 layer) receive samples from franchisees,
    // so their list runs by sample acceptance: the latest accepted booking
    // comes first. 1-layer tenants keep booking order. sortBy "booked" lets a
    // multi-layer user switch back to booking order.
    const isMultiLayerTenant = req.user.tenantId?.modelType !== "1layer";
    const sortByAccepted = isMultiLayerTenant && sortBy !== "booked";

    let query = {
        tenantId: req.user.tenantId._id,
    };
    // The whole lab's list is for the lab itself; any other portal gets only its own bookings.
    if (!isAdminActor(req.user)) {
        query.createdBy = { $in: getActorCreatedByValues(req.user) };
    }

    // ✅ "All Cases" me booked / cancelled (canceled) bookings strictly nahi
    // aani chahiye. Ye condition hamesha lagti hai — koi bhi search, barcode ya
    // status filter ise bypass nahi kar sakta.
    const hiddenStatusExclusion = buildAllCasesHiddenStatusExclusion();

    // Apply basic filters
    if (regNo) query.bookingId = { $regex: regNo, $options: 'i' };
    if (patientName) query.patientName = { $regex: patientName, $options: 'i' };
    if (gender) query.gender = { $regex: gender, $options: 'i' };
    if (patientPhone) query.patientPhone = { $regex: patientPhone, $options: 'i' };
    if (labName) query.labName = { $regex: labName, $options: 'i' };
    if (doctorName) {
        query.$or = [
            { doctorName: { $regex: doctorName, $options: 'i' } },
            { "savedDoctor.doctorName": { $regex: doctorName, $options: 'i' } },
            { "savedDoctor.name": { $regex: doctorName, $options: 'i' } }
        ];
    }
    if (testName) query["tableData.testName"] = { $regex: testName, $options: 'i' };
    if (search) {
        query.$or = [
            { bookingId: { $regex: search, $options: 'i' } },
            { patientName: { $regex: search, $options: 'i' } },
            { patientPhone: { $regex: search, $options: 'i' } },
            { doctorName: { $regex: search, $options: 'i' } },
            { "savedDoctor.doctorName": { $regex: search, $options: 'i' } },
            { "savedDoctor.name": { $regex: search, $options: 'i' } },
            { "tableData.barcodeId": { $regex: search, $options: 'i' } },
            { "tableData.testName": { $regex: search, $options: 'i' } }
        ];
    }
    const statusQuery = buildBookingStatusQuery(status);
    if (statusQuery) {
        // ✅ Selected status ko hidden-status exclusion ke saath AND karo, taaki
        // "booked"/"cancelled" filter select karne par bhi wo bookings list me
        // wapas na aayein. Baaki sabhi statuses (pending, completed, clinical,
        // hold, partially completed, etc.) normally dikhte rahenge.
        query.$and = [
            { status: statusQuery },
            hiddenStatusExclusion,
        ];
    } else {
        // Koi status filter nahi chuna gaya to sirf hidden statuses (booked /
        // cancelled) hataye jayenge — Hold / On Hold bhi ab yahan dikhega.
        query.$and = [hiddenStatusExclusion];
    }

    // "Long TAT" smart filter: only bookings that contain a test, panel or
    // package whose TAT is more than one day.
    if (longTat === true || longTat === "true") {
        const longTatIds = await getLongTatCatalogIds(req.user.tenantId._id);
        if (longTatIds.length === 0) {
            return res.status(200).json({ bookings: [], total: 0, page: pageNumber, limit: limitNumber });
        }
        query.$and.push({ "tableData.ids.id": { $in: longTatIds } });
    }
    if (franchisee) query.createdbyuser = { $regex: franchisee, $options: 'i' };

    if (fromDate || toDate) {
        const from = fromDate ? new Date(fromDate) : null;
        const to = toDate ? new Date(toDate) : null;
        const dateQuery = {};
        if (from && !isNaN(from.getTime())) dateQuery.$gte = from;
        if (to && !isNaN(to.getTime())) {
            to.setHours(23, 59, 59, 999);
            dateQuery.$lte = to;
        }
        if (Object.keys(dateQuery).length > 0) query.createdAt = dateQuery;
    }

    // Handle barcode filter
    if (barcode) {
        const barcodeDocs = await acceptedBarcode.find(
            {
                tenantId: req.user.tenantId._id,
                "barcodes.barcode": { $regex: barcode, $options: 'i' }
            },
            { bookingId: 1 }
        ).lean();

        if (barcodeDocs.length > 0) {
            const bookingIds = barcodeDocs.map(doc => doc.bookingId);
            query.bookingId = { $in: bookingIds };
        } else {
            return res.status(200).json({
                bookings: [],
                total: 0,
                page: pageNumber,
                limit: limitNumber,
            });
        }
    }

    // When the booking's samples were last accepted. Bookings accepted before
    // lastAcceptedAt existed fall back to their status-history accept entry,
    // then to createdAt (admin / bulk bookings are accepted at creation).
    const acceptedHistoryAt = {
        $max: {
            $map: {
                input: {
                    $filter: {
                        input: { $ifNull: ["$statusHistory", []] },
                        as: "entry",
                        cond: { $in: ["$$entry.reason", ["Barcode sample accepted", "Auto-accepted by admin booking"]] }
                    }
                },
                as: "entry",
                in: "$$entry.changedAt"
            }
        }
    };
    const addSampleAcceptedAt = {
        $addFields: {
            sampleAcceptedAt: {
                $ifNull: ["$lastAcceptedAt", { $ifNull: [acceptedHistoryAt, "$createdAt"] }]
            }
        }
    };

    // Sort + page. Sorting by acceptance needs the computed field first; the
    // booking-order sort adds it after paging so only the page computes it.
    const pageStages = sortByAccepted
        ? [
            addSampleAcceptedAt,
            { $sort: { sampleAcceptedAt: -1, createdAt: -1, _id: -1 } },
            { $skip: skip },
            { $limit: limitNumber },
        ]
        : [
            { $sort: { createdAt: -1 } },
            { $skip: skip },
            { $limit: limitNumber },
            ...(isMultiLayerTenant ? [addSampleAcceptedAt] : []),
        ];

    // Fetch bookings with pagination using aggregation pipeline facet
    const facetResults = await newBooking.aggregate([
        { $match: query },
        {
            $facet: {
                totalCount: [{ $count: "total" }],
                bookings: [
                    ...pageStages,
                    {
                        $project: {
                            sampleAcceptedAt: 1,
                            bookingId: 1,
                            date: 1,
                            time: 1,
                            patientName: 1,
                            patientPhone: 1,
                            gender: 1,
                            year: 1,
                            doctorName: 1,
                            labName: 1,
                            franchisee: 1,
                            status: 1,
                            total: 1,
                            createdAt: 1,
                            updatedAt: 1,
                            createdBy: 1,
                            createdbyuser: 1,
                            "tableData.testName": 1,
                            "tableData.barcodeId": 1,
                            "tableData.ids": 1,
                            "statusHistory.newStatus": 1,
                            "statusHistory.changedAt": 1,
                            savedDoctor: 1,
                            savedLab: 1,
                            isreportready: 1,
                            printAudit: 1,
                            actionAudit: 1,
                            signOffAudit: 1,
                            signedBy: 1,
                            signedAt: 1,
                            isSignedOff: 1
                        }
                    }
                ]
            }
        }
    ]);

    const resultFacet = facetResults[0] || {};
    const total = resultFacet.totalCount?.[0]?.total || 0;
    let bookings = resultFacet.bookings || [];

    // Longest TAT per booking (drives the one-click "Process" suggestion).
    // A TAT lookup failure must never break the case list.
    try {
        await attachBookingTatInfo(bookings);
    } catch (tatError) {
        console.error("Booking TAT lookup failed:", tatError.message);
    }
    bookings.forEach((booking) => {
        (booking.tableData || []).forEach((row) => { delete row.ids; });

        // TAT runs from sample receipt (first move to Pending); older bookings
        // without history fall back to their creation time.
        const history = Array.isArray(booking.statusHistory) ? booking.statusHistory : [];
        const statusOf = (entry) => String(entry?.newStatus || "").trim().toLowerCase();
        const receivedEntry = history.find((entry) => statusOf(entry) === "pending");
        const processEntry = [...history].reverse().find((entry) => statusOf(entry) === "process");
        booking.sampleReceivedAt = receivedEntry?.changedAt || booking.createdAt || null;
        booking.processStartedAt = processEntry?.changedAt || null;
        delete booking.statusHistory;
    });

    // Process barcodes, LIS data, and sign-off audit for current page bookings
    if (bookings.length > 0) {
        const bookingIds = bookings.map(b => b.bookingId);

        // Fetch barcodes for current page
        const barcodeData = await acceptedBarcode.find(
            {
                tenantId: req.user.tenantId._id,
                bookingId: { $in: bookingIds }
            },
            { bookingId: 1, barcodes: 1 }
        ).lean();

        // Fetch reports for sign-off status and audit trail fallback (handling string/number types)
        const allPossibleBookingIds = Array.from(new Set([
            ...bookingIds,
            ...bookingIds.map(id => String(id)),
            ...bookingIds.map(id => Number(id)).filter(n => !isNaN(n))
        ]));
        const reportDocs = await reports.find(
            { bookingId: { $in: allPossibleBookingIds } },
            { bookingId: 1, signOff: 1, signedBy: 1, signedAt: 1, isSignedOff: 1, signOffAudit: 1, actionAudit: 1 }
        ).lean();

        const reportMap = new Map();
        reportDocs.forEach(r => {
            if (r.bookingId) {
                reportMap.set(String(r.bookingId).trim().toLowerCase(), r);
            }
        });

        // Create barcode map
        const barcodeMap = new Map();
        const allBarcodeIds = []; // Collect all barcode IDs for LIS check

        // Accepted barcode ke saath save hue test / panel names (unique, trimmed)
        const normalizeTestNames = (list) => {
            const names = [];
            (Array.isArray(list) ? list : [list]).forEach((item) => {
                const raw = typeof item === "string"
                    ? item
                    : (item?.name || item?.Name || item?.testName || "");
                String(raw || "").split(",").map((t) => t.trim()).filter(Boolean).forEach((t) => {
                    if (!names.includes(t)) names.push(t);
                });
            });
            return names;
        };

        barcodeData.forEach(doc => {
            const barcodes = (doc.barcodes || []).map((b) => ({
                barcode: b?.barcode || "",
                sampleType: b?.sampleType || "",
                tests: normalizeTestNames(b?.testandpannelArray)
            })).filter((b) => b.barcode);
            barcodeMap.set(doc.bookingId, barcodes);
            allBarcodeIds.push(...barcodes.map((b) => b.barcode));
        });

        // Check LIS data availability for all barcodes in one query
        let lisAvailabilityMap = new Map();

        if (allBarcodeIds.length > 0) {
            const lisDataDocs = await lisdata.find(
                { "lisData.sample_id": { $in: allBarcodeIds } },
                { "lisData.sample_id": 1 }
            ).lean();

            // Create a set of barcodes that have LIS data for O(1) lookup
            const barcodesWithLis = new Set(
                lisDataDocs.map(doc => doc.lisData?.sample_id).filter(Boolean)
            );

            // Map each barcode to its LIS availability
            allBarcodeIds.forEach(barcodeId => {
                lisAvailabilityMap.set(barcodeId, barcodesWithLis.has(barcodeId));
            });
        }

        // Attach barcodes, LIS status, and sign-off audit to each booking
        bookings.forEach(booking => {
            const bookingBarcodes = barcodeMap.get(booking.bookingId) || [];

            // Booking ke tableData me har barcode ke saath wahi naam save hote hain jo
            // user ne BOOK kiye the (package ka naam + alag se book kiye test / panel).
            // All Cases me yahi dikhana hai — package ke andar ke expanded tests nahi.
            const bookedNamesByBarcode = new Map();
            (booking.tableData || []).forEach((row) => {
                const key = String(row?.barcodeId || "").trim().toLowerCase();
                if (!key) return;
                const existing = bookedNamesByBarcode.get(key) || [];
                bookedNamesByBarcode.set(key, normalizeTestNames([...existing, row?.testName || ""]));
            });

            // Create detailed barcode status array (har accepted barcode ke booked package / tests ke saath).
            // Fallback: agar barcode tableData me nahi mila (e.g. purana / badla hua barcode)
            // to acceptedBarcode ka testandpannelArray (expanded tests) dikhao.
            const barcodeDetails = bookingBarcodes.map(({ barcode, sampleType, tests }) => {
                const bookedNames = bookedNamesByBarcode.get(String(barcode).trim().toLowerCase()) || [];
                return {
                    barcode,
                    sampleType,
                    tests: bookedNames.length > 0 ? bookedNames : tests,
                    isLisPresent: lisAvailabilityMap.get(barcode) || false
                };
            });

            // Backward compatibility - keep old format
            booking.acceptedbarcode = bookingBarcodes.map(({ barcode }) => barcode);

            // New detailed format
            booking.barcodeDetails = barcodeDetails;

            // Overall LIS status - true if ANY barcode has LIS data
            booking.isLisPresent = barcodeDetails.length > 0
                ? barcodeDetails.some(detail => detail.isLisPresent === true)
                : false;

            // Additional stats
            booking.lisStats = {
                total: barcodeDetails.length,
                withLis: barcodeDetails.filter(d => d.isLisPresent).length,
                withoutLis: barcodeDetails.filter(d => !d.isLisPresent).length
            };

            // Sign-off audit synthesis from newBooking or reports collection
            const rep = reportMap.get(String(booking.bookingId || "").trim().toLowerCase());
            const signOffAuditObj = booking.signOffAudit || rep?.signOffAudit;
            const isSigned = Boolean(
                booking.isSignedOff ||
                booking.signedBy ||
                signOffAuditObj?.isSignedOff ||
                rep?.isSignedOff ||
                rep?.signOff === true ||
                rep?.signOff === "true" ||
                rep?.signedBy
            );

            const signedBy =
                booking.signedBy ||
                signOffAuditObj?.signedBy ||
                rep?.signedBy ||
                rep?.signOffAudit?.signedBy ||
                null;

            const signedAt =
                booking.signedAt ||
                signOffAuditObj?.signedAt ||
                rep?.signedAt ||
                rep?.signOffAudit?.signedAt ||
                null;

            const signOffRole =
                signOffAuditObj?.role ||
                rep?.signOffAudit?.role ||
                null;

            booking.isSignedOff = isSigned;
            booking.signedBy = signedBy;
            booking.signedAt = signedAt;
            booking.signOffDetails = {
                isSignedOff: isSigned,
                signedBy: signedBy,
                signedAt: signedAt,
                role: signOffRole
            };

            // Merge actionAudit if present in reports but not in newBooking
            if (!booking.actionAudit && rep?.actionAudit) {
                booking.actionAudit = rep.actionAudit;
            }
        });
    }

    const bookingsWithAttachments = await attachBookingAttachments(bookings, req.user.tenantId._id);

    return res.status(200).json({
        bookings: bookingsWithAttachments,
        total,
        page: pageNumber,
        limit: limitNumber,
    });
});

function escapeRegex(value = "") {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function collectHierarchyUserIds(rootUserId, tenantId) {
    if (!rootUserId || !mongoose.Types.ObjectId.isValid(rootUserId)) {
        return [];
    }

    const collectedIds = new Set([rootUserId.toString()]);
    let frontier = [rootUserId.toString()];

    while (frontier.length > 0) {
        const children = await User.find({
            tenantId,
            createdBy: { $in: frontier }
        }).select("_id").lean();

        frontier = [];

        children.forEach((child) => {
            const childId = child._id.toString();
            if (!collectedIds.has(childId)) {
                collectedIds.add(childId);
                frontier.push(childId);
            }
        });
    }

    return Array.from(collectedIds).map((id) => new mongoose.Types.ObjectId(id));
}

async function attachBookingBarcodeDetails(bookings, tenantId) {
    if (!bookings.length) {
        return bookings;
    }

    const bookingIds = bookings.map((booking) => booking.bookingId);
    const barcodeDocs = await acceptedBarcode.find(
        {
            tenantId,
            bookingId: { $in: bookingIds }
        },
        { bookingId: 1, barcodes: 1 }
    ).lean();

    const barcodeMap = new Map();
    barcodeDocs.forEach((doc) => {
        barcodeMap.set(
            doc.bookingId,
            (doc.barcodes || []).map((item) => item.barcode).filter(Boolean)
        );
    });

    return bookings.map((booking) => {
        const acceptedBarcodes = barcodeMap.get(booking.bookingId) || [];
        const fallbackBarcodes = Array.isArray(booking.tableData)
            ? booking.tableData.map((item) => item.barcodeId).filter(Boolean)
            : [];

        const barcodeList = [...new Set(
            acceptedBarcodes.length > 0 ? acceptedBarcodes : fallbackBarcodes
        )];

        return {
            ...booking,
            barcodeList,
            primaryBarcode: barcodeList[0] || ""
        };
    });
}

function normalizeBookingStatusKey(status = "") {
    const normalized = (status || "").trim().toLowerCase();

    if (normalized === "completed") return "completed";
    if (normalized === "pending") return "pending";
    if (normalized === "process" || normalized === "in process" || normalized === "processing") return "process";
    if (normalized === "partially completed" || normalized === "partial completed" || normalized === "partial" || normalized === "partially ready") {
        return "partiallyCompleted";
    }
    if (normalized === "hold" || normalized === "on hold") return "hold";
    if (normalized === "clinical" || normalized === "clinical stated") return "clinical";
    if (normalized === "booked") return "booked";
    if (normalized === "cancelled" || normalized === "canceled") return "cancelled";

    return "other";
}

const getAdminListBookingsController = asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId._id;
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const {
        bookingOrBarcode = "",
        patientName = "",
        mobileNumber = "",
        status = "",
        startDate = "",
        endDate = "",
        hierarchyUserId = "",
        sortBy = "latest",
        sortOrder = "desc"
    } = req.query;

    const hasSpecificBookingLookup = Boolean(bookingOrBarcode.trim());
    const andConditions = [
        { tenantId }
    ];

    // Portal isolation: only admin actors (admin / super admin and their staff) may
    // list the whole tenant. Franchise portals and their staff only ever see bookings
    // created by their own portal — the same rule as the franchisee website and the
    // booking search. `hierarchyUserId` stays an admin-only filter.
    const isTenantWideViewer = isAdminActor(req.user);
    if (!isTenantWideViewer) {
        andConditions.push({ createdBy: { $in: getActorCreatedByValues(req.user) } });
    }

    if (patientName.trim()) {
        andConditions.push({
            patientName: { $regex: escapeRegex(patientName.trim()), $options: "i" }
        });
    }

    if (mobileNumber.trim()) {
        andConditions.push({
            patientPhone: { $regex: escapeRegex(mobileNumber.trim()), $options: "i" }
        });
    }

    if (status.trim()) {
        if (status.trim().toLowerCase() !== "all") {
            const statusQuery = buildBookingStatusQuery(status.trim());
            if (statusQuery) {
                andConditions.push({ status: statusQuery });
            }
        }
    } else if (!hasSpecificBookingLookup) {
        andConditions.push({
            status: { $nin: ["cancelled", "canceled", "Cancelled", "Canceled"] }
        });
    }

    if (startDate || endDate) {
        const dateQuery = {};

        if (startDate) {
            const parsedStartDate = new Date(startDate);
            parsedStartDate.setHours(0, 0, 0, 0);
            dateQuery.$gte = parsedStartDate;
        }

        if (endDate) {
            const parsedEndDate = new Date(endDate);
            parsedEndDate.setHours(23, 59, 59, 999);
            dateQuery.$lte = parsedEndDate;
        }

        andConditions.push({ date: dateQuery });
    }

    if (bookingOrBarcode.trim()) {
        const bookingRegex = new RegExp(escapeRegex(bookingOrBarcode.trim()), "i");
        const barcodeDocs = await acceptedBarcode.find(
            {
                tenantId,
                "barcodes.barcode": bookingRegex
            },
            { bookingId: 1 }
        ).lean();

        const barcodeBookingIds = barcodeDocs.map((doc) => doc.bookingId);
        const bookingOrBarcodeConditions = [
            { bookingId: bookingRegex },
            { "tableData.barcodeId": bookingRegex }
        ];

        if (barcodeBookingIds.length > 0) {
            bookingOrBarcodeConditions.push({ bookingId: { $in: barcodeBookingIds } });
        }

        andConditions.push({ $or: bookingOrBarcodeConditions });
    }

    if (hierarchyUserId && isTenantWideViewer) {
        const hierarchyUserIds = await collectHierarchyUserIds(hierarchyUserId, tenantId);
        andConditions.push({
            createdBy: { $in: hierarchyUserIds.length ? hierarchyUserIds : [] }
        });
    }

    const query = andConditions.length === 1 ? andConditions[0] : { $and: andConditions };

    const sortFieldMap = {
        latest: "createdAt",
        date: "date",
        name: "patientName",
        status: "status"
    };

    const resolvedSortField = sortFieldMap[sortBy] || "createdAt";
    const resolvedSortOrder = sortOrder === "asc" ? 1 : -1;
    const sortConfig = {
        [resolvedSortField]: resolvedSortOrder,
        createdAt: -1
    };

    const facetResults = await newBooking.aggregate([
        { $match: query },
        {
            $facet: {
                totalCount: [
                    { $count: "total" }
                ],
                summaryRows: [
                    {
                        $group: {
                            _id: "$status",
                            count: { $sum: 1 }
                        }
                    }
                ],
                bookings: [
                    { $sort: sortConfig },
                    { $skip: skip },
                    { $limit: limit },
                    {
                        $lookup: {
                            from: "users",
                            localField: "createdBy",
                            foreignField: "_id",
                            as: "createdBy"
                        }
                    },
                    {
                        $unwind: {
                            path: "$createdBy",
                            preserveNullAndEmptyArrays: true
                        }
                    },
                    {
                        $project: {
                            bookingId: 1,
                            date: 1,
                            time: 1,
                            patientName: 1,
                            patientPhone: 1,
                            gender: 1,
                            year: 1,
                            doctorName: 1,
                            labName: 1,
                            franchisee: 1,
                            status: 1,
                            total: 1,
                            createdAt: 1,
                            updatedAt: 1,
                            createdbyuser: 1,
                            "tableData.testName": 1,
                            "tableData.barcodeId": 1,
                            savedDoctor: 1,
                            savedLab: 1,
                            isreportready: 1,
                            printAudit: 1,
                            createdBy: {
                                $cond: [
                                    { $ifNull: ["$createdBy._id", false] },
                                    {
                                        _id: "$createdBy._id",
                                        fullName: "$createdBy.fullName",
                                        username: "$createdBy.username",
                                        role: "$createdBy.role"
                                    },
                                    "$createdBy"
                                ]
                            }
                        }
                    }
                ]
            }
        }
    ]);

    const resultFacet = facetResults[0] || {};
    const total = resultFacet.totalCount?.[0]?.total || 0;
    const summaryRows = resultFacet.summaryRows || [];
    let bookings = resultFacet.bookings || [];

    bookings = await attachBookingBarcodeDetails(bookings, tenantId);
    bookings = await attachBookingAttachments(bookings, tenantId);

    const summary = {
        total,
        pending: 0,
        process: 0,
        completed: 0,
        partiallyCompleted: 0,
        hold: 0,
        clinical: 0,
        booked: 0,
        cancelled: 0,
        other: 0
    };

    summaryRows.forEach((row) => {
        const key = normalizeBookingStatusKey(row._id || "");
        summary[key] = (summary[key] || 0) + row.count;
    });

    return res.status(200).json({
        bookings,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
        summary
    });
});

const getDashboardDataController = asyncHandler(async (req, res) => {
    const tenantId = req.user.tenantId._id;
    const userRole = req.user.role;
    const permissions = req.user.permissions || {};
    const franchisePage = Math.max(1, Number.parseInt(req.query.franchisePage, 10) || 1);
    const franchiseLimit = 5;
    const franchiseSkip = (franchisePage - 1) * franchiseLimit;

    // Tenant-wide figures are for admin actors only. Every other portal is pinned
    // to its own bookings (staff act for their parent), whatever scope it asks for.
    const isTenantWideViewer = isAdminActor(req.user);
    const scope = isTenantWideViewer
        ? String(req.query.scope || 'all').toLowerCase().trim()
        : 'self';
    const isSelf = scope === 'self';
    const selfCreatedByValues = isTenantWideViewer
        ? toCreatedByMatchValues(req.user._id)
        : getActorCreatedByValues(req.user);

    const startParam = req.query.startDate || req.query.from;
    const endParam = req.query.endDate || req.query.to;

    const bookingMatch = { tenantId };

    if (isSelf) {
        bookingMatch.createdBy = { $in: selfCreatedByValues };
    }

    if (startParam || endParam) {
        const dateQuery = {};
        if (startParam) {
            const parsedStart = new Date(startParam);
            if (!isNaN(parsedStart.getTime())) {
                dateQuery.$gte = parsedStart;
            }
        }
        if (endParam) {
            const parsedEnd = new Date(endParam);
            if (!isNaN(parsedEnd.getTime())) {
                dateQuery.$lte = parsedEnd;
            }
        }
        if (Object.keys(dateQuery).length > 0) {
            bookingMatch.$or = [
                { createdAt: dateQuery },
                {
                    $and: [
                        { createdAt: { $exists: false } },
                        { date: dateQuery }
                    ]
                }
            ];
        }
    }

    const franchiseeFilter = {
        tenantId,
        role: { $ne: 'staff' },
        isActive: true
    };
    if (isSelf) {
        franchiseeFilter.createdBy = { $in: selfCreatedByValues };
    }
    const canViewFranchisees = permissions.canManageUsers || userRole !== 'staff';
    const franchiseeQuery = canViewFranchisees
        ? User.find({
            ...franchiseeFilter
        })
            .select('fullName address phoneNo email isActive')
            .sort({ fullName: 1, _id: 1 })
            .skip(franchiseSkip)
            .limit(franchiseLimit)
            .lean()
        : Promise.resolve([]);
    const franchiseeCountQuery = canViewFranchisees
        ? User.countDocuments(franchiseeFilter)
        : Promise.resolve(0);

    const dashboardAggregation = newBooking.aggregate([
        { $match: bookingMatch },
        {
            $facet: {
                stats: [
                    {
                        $group: {
                            _id: null,
                            totalBookings: { $sum: 1 },
                            totalRevenue: { $sum: { $ifNull: ["$total", 0] } },
                            // Open cases: Pending plus cases moved to Process (any casing).
                            pendingTests: {
                                $sum: {
                                    $cond: [
                                        { $in: [{ $toLower: { $trim: { input: { $ifNull: ["$status", ""] } } } }, ["pending", "process"]] },
                                        1,
                                        0
                                    ]
                                }
                            }
                        }
                    }
                ],
                monthly: [
                    {
                        $project: {
                            chartDate: { $ifNull: ["$date", "$createdAt"] },
                            total: 1
                        }
                    },
                    { $match: { chartDate: { $type: "date" } } },
                    {
                        $group: {
                            _id: { year: { $year: "$chartDate" }, month: { $month: "$chartDate" } },
                            total: { $sum: { $ifNull: ["$total", 0] } }
                        }
                    },
                    { $sort: { "_id.year": 1, "_id.month": 1 } }
                ],
                daily: [
                    {
                        $project: {
                            chartDate: { $ifNull: ["$date", "$createdAt"] },
                            total: 1
                        }
                    },
                    { $match: { chartDate: { $type: "date" } } },
                    {
                        $group: {
                            _id: {
                                year: { $year: "$chartDate" },
                                month: { $month: "$chartDate" },
                                day: { $dayOfMonth: "$chartDate" }
                            },
                            total: { $sum: { $ifNull: ["$total", 0] } }
                        }
                    },
                    { $sort: { "_id.year": -1, "_id.month": -1, "_id.day": -1 } },
                    { $limit: 30 },
                    { $sort: { "_id.year": 1, "_id.month": 1, "_id.day": 1 } }
                ],
                topTests: [
                    { $match: { "tableData.0.testName": { $exists: true, $ne: null, $ne: "" } } },
                    { $project: { firstTestName: { $arrayElemAt: ["$tableData.testName", 0] } } },
                    { $group: { _id: "$firstTestName", count: { $sum: 1 } } },
                    { $sort: { count: -1, _id: 1 } },
                    { $limit: 4 }
                ]
            }
        }
    ]);

    const [dashboardRows, franchisees, franchiseeCount] = await Promise.all([
        dashboardAggregation,
        franchiseeQuery,
        franchiseeCountQuery
    ]);
    const dashboardRow = dashboardRows[0] || {};
    const statsRows = dashboardRow.stats || [];
    const monthlyRows = dashboardRow.monthly || [];
    const dailyRows = dashboardRow.daily || [];
    const topTestRows = dashboardRow.topTests || [];

    // Initialize response structure
    const response = {
        scope: isSelf ? "self" : "all",
        stats: {
            totalBookings: 0,
            totalRevenue: 0,
            pendingTests: 0,
            activeFranchises: 0
        },
        charts: {
            monthlyRevenue: { labels: [], data: [] },
            dailyRevenue: { labels: [], data: [] },
            topTests: { labels: [], data: [] }
        },
        franchisees: []
    };

    const stats = statsRows[0] || {
        totalBookings: 0,
        totalRevenue: 0,
        pendingTests: 0
    };

    response.stats = {
        totalBookings: stats.totalBookings,
        totalRevenue: Math.round(stats.totalRevenue || 0),
        pendingTests: stats.pendingTests,
        activeFranchises: franchiseeCount
    };

    response.charts.monthlyRevenue = {
        labels: monthlyRows.map((row) => `${row._id.year}-${String(row._id.month).padStart(2, '0')}`),
        data: monthlyRows.map((row) => Math.round(row.total || 0))
    };

    response.charts.dailyRevenue = {
        labels: dailyRows.map((row) => `${row._id.year}-${String(row._id.month).padStart(2, '0')}-${String(row._id.day).padStart(2, '0')}`),
        data: dailyRows.map((row) => Math.round(row.total || 0))
    };

    response.charts.topTests = {
        labels: topTestRows.map((row) => row._id),
        data: topTestRows.map((row) => row.count)
    };

    // Add franchisees data
    response.franchisees = franchisees;
    response.franchisePagination = {
        page: Math.min(franchisePage, Math.max(1, Math.ceil(franchiseeCount / franchiseLimit))),
        limit: franchiseLimit,
        total: franchiseeCount,
        totalPages: Math.max(1, Math.ceil(franchiseeCount / franchiseLimit))
    };

    return res.status(200).json(response);
});

const updatebookingstatus = asyncHandler(async (req, res) => {

    const { barcode, status, bookingId } = req.body;
    const tenantId = req.user.tenantId._id;
    const barcodeValue = String(barcode?.barcode || "").trim();
    const cleanBookingId = String(bookingId || "").trim();

    if (!barcodeValue || !cleanBookingId) {
        return res.status(400).json({
            success: false,
            message: "Barcode ID and Booking ID are required."
        });
    }

    if (!status || status.toLowerCase() !== "pending") {
        return res.status(400).json({
            success: false,
            message: "Booking not accepted. Please try again."
        });
    }

    const targetBooking = await newBooking.findOne({
        tenantId,
        bookingId: cleanBookingId
    }).select("patientName bookingId status isSignedOff signedBy").lean();

    if (!targetBooking) {
        return res.status(404).json({
            success: false,
            message: "Booking not found."
        });
    }

    const currentStatusLower = String(targetBooking.status || "").trim().toLowerCase();
    if (currentStatusLower === "cancelled" || currentStatusLower === "canceled") {
        return res.status(400).json({
            success: false,
            message: "This booking has been cancelled and its sample cannot be accepted."
        });
    }

    // Check if barcode is already accepted in this booking
    const alreadyAcceptedInBooking = await acceptedBarcode.findOne({
        tenantId,
        bookingId: cleanBookingId,
        "barcodes.barcode": barcodeValue
    }).select("_id barcodes").lean();

    if (alreadyAcceptedInBooking) {
        const acceptedEntry = (alreadyAcceptedInBooking.barcodes || []).find(
            (item) => String(item?.barcode || "").trim() === barcodeValue
        );
        return res.status(409).json({
            success: false,
            alreadyAccepted: true,
            canLose: true,
            acceptedAt: acceptedEntry?.createdAt || acceptedEntry?.updatedAt || null,
            message: "Not accepted: This sample has already been accepted. If you want to lose it, click the Lose button."
        });
    }

    // Check if barcode already exists in another active booking
    const otherAcceptedDocs = await acceptedBarcode.find({
        tenantId,
        bookingId: { $ne: cleanBookingId },
        "barcodes.barcode": barcodeValue
    }).select("_id bookingId").lean();

    if (otherAcceptedDocs.length > 0) {
        const otherBookingIds = otherAcceptedDocs.map((doc) => doc.bookingId).filter(Boolean);
        const activeOtherBooking = await newBooking.findOne({
            tenantId,
            bookingId: { $in: otherBookingIds },
            status: { $nin: ["cancelled", "canceled", "Cancelled", "Canceled"] }
        }).select("_id").lean();

        if (activeOtherBooking) {
            console.log("booking already present in another booking");
            return res.status(409).json({
                success: false,
                alreadyAccepted: true,
                inAnotherBooking: true,
                canLose: false,
                message: "This barcode has already been accepted in another booking."
            });
        }
    }

    const barcodePayload = {
        ...barcode,
        barcode: barcodeValue
    };

    const existingAcceptedDoc = await acceptedBarcode.findOne({
        tenantId,
        bookingId: cleanBookingId
    }).select("_id").lean();

    if (existingAcceptedDoc) {
        const pushedDoc = await acceptedBarcode.findOneAndUpdate(
            {
                _id: existingAcceptedDoc._id,
                "barcodes.barcode": { $ne: barcodeValue }
            },
            {
                $push: { barcodes: barcodePayload }
            },
            { new: true }
        );

        if (!pushedDoc) {
            return res.status(409).json({
                success: false,
                alreadyAccepted: true,
                canLose: true,
                message: "Not accepted: This sample has already been accepted. If you want to lose it, click the Lose button."
            });
        }
    } else {
        await acceptedBarcode.create({
            tenantId,
            bookingId: cleanBookingId,
            barcodes: [barcodePayload]
        });
    }

    let updatedStatus = targetBooking;
    // Every accepted barcode stamps the booking, so All Cases can list the
    // latest accepted booking first (also when its 2nd / 3rd sample arrives).
    const acceptedAt = new Date();

    // A newly accepted barcode always needs results, so the booking goes back to
    // pending from any status, including completed / partially completed.
    // (Cancelled bookings and already accepted barcodes were refused above.)
    // isreportready is cleared too, so All Cases offers "Enter result" again.
    const acceptUpdate = {
        $set: { isreportready: false, lastAcceptedAt: acceptedAt }
    };
    if (currentStatusLower !== "pending") {
        acceptUpdate.$set.status = "pending";
        acceptUpdate.$push = {
            statusHistory: {
                previousStatus: targetBooking.status || "booked",
                newStatus: "pending",
                reason: "Barcode sample accepted",
                changedBy: req.user._id,
                changedByRole: req.user.role,
                changedAt: acceptedAt
            }
        };
    }

    // An earlier sign-off does not cover the new sample. Completion happens on
    // the sign-off click, so a leftover sign-off would also keep the booking
    // stuck in pending after its new results are entered. The action history is
    // kept; only the current sign-off state is cleared.
    const clearedSignOff = { isSignedOff: false, signedBy: null, signedAt: null };
    const reopenedReport = await reports.findOneAndUpdate(
        {
            bookingId: cleanBookingId,
            tenantId,
            $or: [{ signOff: true }, { isSignedOff: true }]
        },
        { $set: { ...clearedSignOff, signOff: false, signedById: null, signedByRole: null } }
    ).select("_id").lean();
    if (reopenedReport || targetBooking.isSignedOff || targetBooking.signedBy) {
        Object.assign(acceptUpdate.$set, clearedSignOff, {
            "signOffAudit.isSignedOff": false,
            "signOffAudit.signedBy": null,
            "signOffAudit.signedAt": null,
            "signOffAudit.signedById": null
        });
    }

    updatedStatus = await newBooking.findOneAndUpdate(
        { tenantId, bookingId: cleanBookingId },
        acceptUpdate,
        { new: true }
    ).select("patientName bookingId status");

    if (!updatedStatus) {
        return res.status(400).json({
            success: false,
            message: "Booking not accepted. Please try again."
        });
    }

    // ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â° staff ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ parentUser ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€¹Ã¢â‚¬Â  ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â­ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ notify ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡
    if (req.user.role === 'staff') {
        await User.findByIdAndUpdate(req.user._id, {
            $push: {
                activities: {
                    activityType: "other",
                    details: {
                        staffId: req.user._id,
                        staffName: req.user.fullName,
                        action: `${req.user.fullName} accepted barcode samples`,
                        bookingName: updatedStatus.patientName,
                        sample: barcode,
                        bookingId: updatedStatus.bookingId,
                    },
                    reference: {
                        model: "Booking",
                        id: updatedStatus._id
                    },
                    timestamp: new Date()
                }
            }
        });
    }

    return res.status(200).json({
        success: true,
        message: "Sample accepted successfully and booking status updated."
    });
})

const rejectBookingcontroller = async (req, res) => {
    const { bookingId } = req.body;
    const tenantId = req.user.tenantId._id;

    let userRole;
    if (req.user.role === "staff") {
        userRole = req.user.parentRole
    } else {
        userRole = req.user.role
    }
    // 1ÃƒÆ’Ã‚Â¯Ãƒâ€šÃ‚Â¸Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢Ãƒâ€ Ã¢â‚¬â„¢Ãƒâ€šÃ‚Â£ Booking cancel ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¨ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾
    const updatedStatus = await newBooking.findOneAndUpdate(
        {
            tenantId,
            bookingId
        },
        {
            status: "cancelled",
            isreportready: false
        },
        { new: true }
    ).select("patientName bookingId createdBy total");

    if (userRole !== "admin") {
        if (!updatedStatus) {
            throw new Error("Booking status not updated");
        }

        // 2ÃƒÆ’Ã‚Â¯Ãƒâ€šÃ‚Â¸Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢Ãƒâ€ Ã¢â‚¬â„¢Ãƒâ€šÃ‚Â£ User ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¨ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾
        const user = await User.findById(updatedStatus.createdBy).select("_id").lean();

        if (!user) {
            throw new Error("User not found");
        }

        // 3ÃƒÆ’Ã‚Â¯Ãƒâ€šÃ‚Â¸Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢Ãƒâ€ Ã¢â‚¬â„¢Ãƒâ€šÃ‚Â£ Wallet amount ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€¦Ã¢â‚¬Å“ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¼ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¨ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾
        const updatedUser = await User.findByIdAndUpdate(
            user._id,
            {
                $inc: { bookingWallet: Number(updatedStatus.total) }
            },
            { new: true }
        );

        if (!updatedUser) {
            throw new Error("Refund not initiated");
        }
    }

    // ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â° staff ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ parentUser ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€¹Ã¢â‚¬Â  ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â­ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ notify ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡
    if (req.user.role === 'staff') {
        await User.findByIdAndUpdate(req.user._id, {
            $push: {
                activities: {
                    activityType: "booking_cancellation",
                    details: {
                        staffId: req.user._id,
                        staffName: req.user.fullName,
                        action: `${req.user.fullName} reject booking status`,
                        bookingName: updatedStatus.patientName,
                        bookingId: updatedStatus.bookingId,

                    },
                    reference: {
                        model: "Booking",
                        id: updatedStatus._id
                    },
                    timestamp: new Date()
                }
            }
        });
    }

    // 4ÃƒÆ’Ã‚Â¯Ãƒâ€šÃ‚Â¸Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¢Ãƒâ€ Ã¢â‚¬â„¢Ãƒâ€šÃ‚Â£ Success response
    return res.status(200).json({ message: "Booking cancelled successfully, Refund initiated" });
};

const CompleteBookingcontroller = async (req, res) => {
    const { bookingid, reason = "Report completed" } = req.body;

    const reportDoc = await reports.findOne({ bookingId: bookingid })
        .select("completionMeta CategoryAndTest status signOff")
        .lean();

    if (!reportDoc || reportDoc.signOff !== true) {
        return res.status(400).json({
            message: "Booking completion is allowed only after the report is signed off.",
            signOffRequired: true
        });
    }

    const bookingStatus = isReportPartialFromStoredData(reportDoc)
        ? PARTIALLY_COMPLETED_STATUS
        : "completed";

    const transition = await transitionBookingStatus({
        bookingId: bookingid,
        tenantId: req.user.tenantId._id,
        actor: req.user,
        status: bookingStatus,
        reason,
    });
    const updatedStatus = transition.booking;
    updatedStatus.isreportready = true;
    await updatedStatus.save();
    // console.log("updated: ", updatedStatus);

    if (!updatedStatus) {
        throw new Error("status not updated");
    }

    // ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â° staff ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ parentUser ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€¹Ã¢â‚¬Â  ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â­ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ notify ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡
    if (req.user.role === 'staff') {
        await User.findByIdAndUpdate(req.user._id, {
            $push: {
                activities: {
                    activityType: "other",
                    details: {
                        staffId: req.user._id,
                        staffName: req.user.fullName,
                        action: `${req.user.fullName} updated booking status to ${bookingStatus}`,
                        bookingName: updatedStatus.patientName,
                        bookingId: updatedStatus.bookingId,
                    },
                    reference: {
                        model: "Booking",
                        id: updatedStatus._id
                    },
                    timestamp: new Date()
                }
            }
        });
    }

    return res.status(200).json({ message: "booking status updated successfully" });
}

const statusBookingcontroller = asyncHandler(async (req, res) => {
    const { bookingid, status, reason, requestId } = req.body;
    const transition = await transitionBookingStatus({
        bookingId: bookingid,
        tenantId: req.user.tenantId._id,
        actor: req.user,
        status,
        reason,
        requestId,
    });
    const updatedStatus = transition.booking;
    // console.log("updated: ", updatedStatus);

    if (!updatedStatus) {
        throw new Error("status not updated");
    }

    // ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â° staff ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ parentUser ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€¹Ã¢â‚¬Â  ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â­ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ notify ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡
    if (req.user.role === 'staff') {
        await User.findByIdAndUpdate(req.user._id, {
            $push: {
                activities: {
                    activityType: "booking_updated",
                    details: {
                        staffId: req.user._id,
                        staffName: req.user.fullName,
                        action: `${req.user.fullName} updated booking ${status}`,
                        bookingName: updatedStatus.patientName,
                        bookingId: updatedStatus.bookingId,

                    },
                    reference: {
                        model: "Booking",
                        id: updatedStatus._id
                    },
                    timestamp: new Date()
                }
            }
        });
    }
    return res.status(200).json({
        message: transition.changed ? "booking status updated successfully" : "booking status unchanged",
        changed: transition.changed,
        status: updatedStatus.status,
    });
})

const deleteBarcode = asyncHandler(async (req, res) => {
    const { barcodeId, bookingId } = req.body;
    const tenantId = req.user.tenantId._id;
    const cleanBarcodeId = String(barcodeId || "").trim();
    const cleanBookingId = String(bookingId || "").trim();

    if (!cleanBarcodeId) {
        return res.status(400).json({
            success: false,
            message: "Barcode ID is required.",
            error: "barcodeId is required"
        });
    }

    const query = {
        tenantId,
        "barcodes.barcode": cleanBarcodeId,
        status: { $ne: "cancelled" }
    };
    if (cleanBookingId) {
        query.bookingId = cleanBookingId;
    }

    let savedBarcode = await acceptedBarcode.findOne(query).select("_id bookingId barcodes").lean();
    if (!savedBarcode && cleanBookingId) {
        savedBarcode = await acceptedBarcode.findOne({
            tenantId,
            "barcodes.barcode": cleanBarcodeId,
            status: { $ne: "cancelled" }
        }).select("_id bookingId barcodes").lean();
    }

    if (!savedBarcode) {
        return res.status(404).json({
            success: false,
            message: "This sample has not been accepted yet."
        });
    }

    const barcodeExists = savedBarcode.barcodes?.some(
        (barcode) => String(barcode?.barcode || "").trim() === cleanBarcodeId
    );
    if (!barcodeExists) {
        return res.status(404).json({
            success: false,
            message: "Sample barcode not found.",
            error: "Barcode not found"
        });
    }

    const updatedDocument = await acceptedBarcode.findByIdAndUpdate(
        savedBarcode._id,
        { $pull: { barcodes: { barcode: cleanBarcodeId } } },
        { new: true }
    );

    // ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â° staff ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ parentUser ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€¹Ã¢â‚¬Â  ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â­ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ notify ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡
    if (req.user.role === 'staff') {
        await User.findByIdAndUpdate(req.user._id, {
            $push: {
                activities: {
                    activityType: "other",
                    details: {
                        staffId: req.user._id,
                        staffName: req.user.fullName,
                        action: `${req.user.fullName} Deleted Barcode`,
                        barcodeId: barcodeId,

                    },
                    reference: {
                        model: "Booking",
                        id: savedBarcode._id
                    },
                    timestamp: new Date()
                }
            }
        });
    }

    return res.status(200).json({
        success: true,
        message: "Sample has been lost successfully. You can accept it again if needed.",
        updatedDocument
    });
});

// ============================================================================
// Sample (barcode) scope: which booked investigations belong to which barcode
// ----------------------------------------------------------------------------
// One booking row (tableData entry) = one barcode = one sample tube. The
// Samples page popup and Enter Result (getbarcodeTests) both use this ONE
// resolver, so what the admin sees while accepting a barcode is exactly what
// that barcode adds to Enter Result - never anything from another barcode.
//
// Every booked investigation is tied to the barcode(s) that own it and is
// returned only when an owning barcode is accepted:
//   1. A test / panel booked directly in a row is owned by that row.
//   2. A package is split by sample type. A member is owned by the rows that
//      carry the package with the member's sample type; failing that, by any
//      row of the booking with that sample type. A member whose sample type
//      matches no row (blank / changed in the catalogue) cannot be tied to one
//      barcode: it is returned only when EVERY barcode carrying the package is
//      accepted, so it can never come from a pending sample.
//   3. A panel collected in several barcodes drops the inner tests whose sample
//      type belongs only to its un-accepted barcodes.
//   4. An accepted barcode that is no longer in tableData (old data) keeps the
//      items stored at acceptance, minus anything whose sample type belongs
//      only to un-accepted barcodes.
// Package members are resolved by id. The mirrored name lists (testname /
// pannelname) are used only for names no id-based member covers, so a
// same-named test of another sample type is never pulled in.
// ============================================================================
const SCOPE_COLLECTIONS = new Set(["testSchema", "addPannel", "Package"]);

function toScopeItemRefs(items = []) {
    const seen = new Set();
    const refs = [];
    (Array.isArray(items) ? items : []).forEach((item) => {
        const id = item?.id ?? item?._id;
        const collectionName = item?.collectionName;
        if (!id || !SCOPE_COLLECTIONS.has(collectionName)) return;
        const idString = String(id);
        if (!mongoose.Types.ObjectId.isValid(idString)) return;
        const key = `${collectionName}_${idString}`;
        if (seen.has(key)) return;
        seen.add(key);
        refs.push({ id: idString, collectionName });
    });
    return refs;
}

// Booking rows + accepted entries -> scope rows:
// { barcode, sampleType (normalized), sampleTypeLabel, items, accepted, fromBooking }
function buildBarcodeScopeRows(tableData = [], acceptedEntries = []) {
    const barcodeKey = (value) => String(value ?? "").trim();
    const acceptedByKey = new Map();
    (Array.isArray(acceptedEntries) ? acceptedEntries : []).forEach((entry) => {
        const key = barcodeKey(entry?.barcode);
        if (!key) return;
        if (!acceptedByKey.has(key)) acceptedByKey.set(key, []);
        acceptedByKey.get(key).push(entry);
    });

    const rows = [];
    const matchedKeys = new Set();
    (Array.isArray(tableData) ? tableData : []).forEach((row) => {
        const barcode = barcodeKey(row?.barcodeId || row?.confirmBarcodeId);
        const accepted = Boolean(barcode) && acceptedByKey.has(barcode);
        if (accepted) matchedKeys.add(barcode);
        rows.push({
            barcode,
            sampleType: normalizeSampleType(row?.typeOfSample),
            sampleTypeLabel: String(row?.typeOfSample || "").trim(),
            items: toScopeItemRefs(row?.ids),
            accepted,
            fromBooking: true
        });
    });

    // Accepted barcode with no booking row (older data): use what was stored.
    acceptedByKey.forEach((entries, barcode) => {
        if (matchedKeys.has(barcode)) return;
        const sampleTypeLabel = String(entries.find((entry) => entry?.sampleType)?.sampleType || "").trim();
        rows.push({
            barcode,
            sampleType: normalizeSampleType(sampleTypeLabel),
            sampleTypeLabel,
            items: toScopeItemRefs(entries.flatMap((entry) => entry?.testIds || [])),
            accepted: true,
            fromBooking: false
        });
    });

    return rows;
}

async function resolveBarcodeScope(tid, rows = []) {
    const namesByRow = rows.map(() => []);
    const refsByRow = rows.map(() => []);
    const result = { singleTests: [], panels: [], investigations: [], namesByRow, refsByRow };
    if (!rows.some((row) => row.accepted)) return result;

    const tenantKey = String(tid);
    const toObjectIds = (ids = []) => {
        const seen = new Set();
        const objectIds = [];
        ids.forEach((id) => {
            const idString = String(id ?? "");
            if (!idString || seen.has(idString) || !mongoose.Types.ObjectId.isValid(idString)) return;
            seen.add(idString);
            objectIds.push(new mongoose.Types.ObjectId(idString));
        });
        return objectIds;
    };
    // Booked ids may point to the base catalogue item or to the tenant copy:
    // prefer the tenant copy, keep the exact id as fallback.
    const catalogueQuery = (ids, alternateKey) => ({
        $or: [
            { tenantId: tid, $or: [{ _id: { $in: ids } }, { [alternateKey]: { $in: ids } }] },
            { _id: { $in: ids } }
        ]
    });
    const lookupMap = (docs = [], alternateKey) => {
        const map = new Map();
        docs.forEach((doc) => {
            if (!doc?._id) return;
            const isTenantCopy = String(doc.tenantId || "") === tenantKey;
            // A base item never overwrites its tenant copy.
            const put = (key) => { if (!map.has(key) || isTenantCopy) map.set(key, doc); };
            put(String(doc._id));
            if (doc[alternateKey]) put(String(doc[alternateKey]));
        });
        return map;
    };
    const fetchByIds = (model, ids, alternateKey, select) => (ids.length
        ? model.find(catalogueQuery(ids, alternateKey)).select(`${select} tenantId ${alternateKey}`).lean()
        : Promise.resolve([]));
    const idsOf = (collectionName) => toObjectIds(rows.flatMap((row) =>
        row.items.filter((item) => item.collectionName === collectionName).map((item) => item.id)));

    const [directTests, directPanels, packageDocs] = await Promise.all([
        fetchByIds(testSchema, idsOf("testSchema"), "originalTestId", LAB_REPORT_TEST_SELECT),
        fetchByIds(addPannel, idsOf("addPannel"), "originalPanelId", LAB_REPORT_PANEL_SELECT),
        fetchByIds(Package, idsOf("Package"), "originalPackageId", "packageName testIds pannelIds testname pannelname")
    ]);
    const packageMap = lookupMap(packageDocs, "originalPackageId");

    const [memberTests, memberPanels] = await Promise.all([
        fetchByIds(testSchema, toObjectIds(packageDocs.flatMap((pkg) => pkg.testIds || [])), "originalTestId", LAB_REPORT_TEST_SELECT),
        fetchByIds(addPannel, toObjectIds(packageDocs.flatMap((pkg) => pkg.pannelIds || [])), "originalPanelId", LAB_REPORT_PANEL_SELECT)
    ]);
    const testsMap = lookupMap([...directTests, ...memberTests], "originalTestId");
    const panelsMap = lookupMap([...directPanels, ...memberPanels], "originalPanelId");

    // Package members by id; names only for members no id covers (old packages).
    const nameKey = (value) => String(value ?? "").trim().toLowerCase();
    const idMembersOf = (pkg) => ({
        tests: (pkg.testIds || []).map((id) => testsMap.get(String(id))).filter(Boolean),
        panels: (pkg.pannelIds || []).map((id) => panelsMap.get(String(id))).filter(Boolean)
    });
    const uncoveredNamesOf = (names, coveredDocs, field) => {
        const covered = new Set(coveredDocs.map((doc) => nameKey(doc[field])));
        const picked = new Map();
        (Array.isArray(names) ? names : []).forEach((name) => {
            const key = nameKey(name);
            if (key && !covered.has(key) && !picked.has(key)) picked.set(key, String(name).trim());
        });
        return [...picked.values()];
    };
    const uncoveredTestNames = new Set();
    const uncoveredPanelNames = new Set();
    packageDocs.forEach((pkg) => {
        const members = idMembersOf(pkg);
        uncoveredNamesOf(pkg.testname, members.tests, "Name").forEach((name) => uncoveredTestNames.add(name));
        uncoveredNamesOf(pkg.pannelname, members.panels, "name").forEach((name) => uncoveredPanelNames.add(name));
    });
    const byNameQuery = (field, names) => ({
        $or: [
            { tenantId: tid, [field]: { $in: names } },
            { $and: [{ [field]: { $in: names } }, { $or: [{ tenantId: null }, { tenantId: { $exists: false } }] }] }
        ]
    });
    const [namedTests, namedPanels] = await Promise.all([
        uncoveredTestNames.size
            ? testSchema.find(byNameQuery("Name", [...uncoveredTestNames])).select(`${LAB_REPORT_TEST_SELECT} tenantId originalTestId`).lean()
            : Promise.resolve([]),
        uncoveredPanelNames.size
            ? addPannel.find(byNameQuery("name", [...uncoveredPanelNames])).select(`${LAB_REPORT_PANEL_SELECT} tenantId originalPanelId`).lean()
            : Promise.resolve([])
    ]);
    const findByName = (docs, field, name) => {
        const matches = docs.filter((doc) => nameKey(doc[field]) === nameKey(name));
        return matches.find((doc) => String(doc.tenantId || "") === tenantKey) || matches[0] || null;
    };

    const nestedTests = await fetchByIds(
        testSchema,
        toObjectIds([...panelsMap.values(), ...namedPanels].flatMap((panel) => panel.testsId || [])),
        "originalTestId",
        LAB_REPORT_TEST_SELECT
    );
    const nestedTestsMap = lookupMap(nestedTests, "originalTestId");

    // --- Ownership: every candidate collects "claims" (owner rows) ---
    const candidates = new Map();
    const claim = (kind, doc, owners, options = {}) => {
        if (!doc?._id) return null;
        const ownerRows = [...new Set(owners)];
        if (!ownerRows.length) return null;
        const key = `${kind}_${doc._id}`;
        if (!candidates.has(key)) candidates.set(key, { kind, doc, claims: [] });
        candidates.get(key).claims.push({
            owners: ownerRows,
            requireAll: Boolean(options.requireAll),
            stored: Boolean(options.stored)
        });
        return key;
    };

    // Rows carrying each package (a package spanning several sample types is
    // booked into every one of those rows).
    const carriersByPackage = new Map();
    rows.forEach((row, index) => {
        row.items.forEach((item) => {
            if (item.collectionName !== "Package") return;
            const pkg = packageMap.get(item.id);
            if (!pkg) return;
            const pkgKey = String(pkg._id);
            if (!carriersByPackage.has(pkgKey)) carriersByPackage.set(pkgKey, { pkg, carriers: new Set() });
            carriersByPackage.get(pkgKey).carriers.add(index);
        });
    });

    const memberKeysByPackage = new Map();
    const expandPackage = (pkgKey) => {
        if (memberKeysByPackage.has(pkgKey)) return;
        const { pkg, carriers } = carriersByPackage.get(pkgKey);
        const carrierRows = [...carriers];
        const memberKeys = new Set();
        memberKeysByPackage.set(pkgKey, memberKeys);

        const assign = (kind, doc, rawSampleTypes) => {
            if (!doc?._id) return;
            const types = toSampleTypeList(rawSampleTypes);
            let owners = carrierRows.filter((index) => types.includes(rows[index].sampleType));
            if (!owners.length) {
                owners = rows.map((_, index) => index).filter((index) => types.includes(rows[index].sampleType));
            }
            const key = owners.length
                ? claim(kind, doc, owners)
                : claim(kind, doc, carrierRows, { requireAll: true });
            if (key) memberKeys.add(key);
        };

        const members = idMembersOf(pkg);
        members.tests.forEach((doc) => assign("test", doc, doc.sampleType));
        members.panels.forEach((doc) => assign("panel", doc, doc.sample_types));
        uncoveredNamesOf(pkg.testname, members.tests, "Name").forEach((name) => {
            const doc = findByName(namedTests, "Name", name);
            assign("test", doc, doc?.sampleType);
        });
        uncoveredNamesOf(pkg.pannelname, members.panels, "name").forEach((name) => {
            const doc = findByName(namedPanels, "name", name);
            assign("panel", doc, doc?.sample_types);
        });
    };

    // Booking order: direct items and packages as they appear row by row.
    rows.forEach((row, index) => {
        const stored = !row.fromBooking;
        row.items.forEach((item) => {
            if (item.collectionName === "testSchema") {
                claim("test", testsMap.get(item.id), [index], { stored });
            } else if (item.collectionName === "addPannel") {
                claim("panel", panelsMap.get(item.id), [index], { stored });
            } else {
                const pkg = packageMap.get(item.id);
                if (pkg) expandPackage(String(pkg._id));
            }
        });
    });

    // --- Keep only what an accepted barcode owns ---
    const acceptedTypes = new Set(rows.filter((row) => row.accepted && row.sampleType).map((row) => row.sampleType));
    const pendingTypes = new Set(rows
        .filter((row) => !row.accepted && row.sampleType && !acceptedTypes.has(row.sampleType))
        .map((row) => row.sampleType));
    // True when the sample type is known and is collected only in un-accepted barcodes.
    const onlyInPending = (rawSampleTypes, okTypes, pending) => {
        const types = toSampleTypeList(rawSampleTypes);
        return types.length > 0 && !types.some((type) => okTypes.has(type)) && types.some((type) => pending.has(type));
    };
    const claimHolds = (candidate, entry) => {
        if (entry.requireAll) return entry.owners.every((index) => rows[index].accepted);
        if (!entry.owners.some((index) => rows[index].accepted)) return false;
        if (!entry.stored) return true;
        const rawTypes = candidate.kind === "panel" ? candidate.doc.sample_types : candidate.doc.sampleType;
        return !onlyInPending(rawTypes, acceptedTypes, pendingTypes);
    };

    const includedKeys = new Set();
    candidates.forEach((candidate, key) => {
        const holding = candidate.claims.filter((entry) => claimHolds(candidate, entry));
        if (!holding.length) return;
        const { kind, doc } = candidate;

        if (kind === "panel") {
            const ownerRows = [...new Set(candidate.claims.flatMap((entry) => entry.owners))];
            const okTypes = new Set(ownerRows
                .filter((index) => rows[index].accepted)
                .map((index) => rows[index].sampleType)
                .filter(Boolean));
            const pending = new Set(ownerRows
                .filter((index) => !rows[index].accepted)
                .map((index) => rows[index].sampleType)
                .filter((type) => type && !okTypes.has(type)));
            const innerTests = (doc.testsId || []).map((id) => nestedTestsMap.get(String(id))).filter(Boolean);
            const visibleInnerTests = innerTests.filter((test) => !onlyInPending(test.sampleType, okTypes, pending));
            if (innerTests.length > 0 && visibleInnerTests.length === 0) return;
            result.panels.push({ ...doc, testsId: visibleInnerTests });
        } else {
            result.singleTests.push(doc);
        }

        includedKeys.add(key);
        const name = kind === "panel" ? doc.name : doc.Name;
        const ref = { id: doc._id, collectionName: kind === "panel" ? "addPannel" : "testSchema" };
        new Set(holding.flatMap((entry) => entry.owners)).forEach((index) => {
            if (!rows[index].accepted) return;
            if (name && !namesByRow[index].includes(name)) namesByRow[index].push(name);
            refsByRow[index].push(ref);
        });
    });

    // Investigation header: booked items that made it in, in booking order.
    // A package shows only its package name.
    const seenInvestigations = new Set();
    const pushInvestigation = (name) => {
        const cleanName = String(name ?? "").trim();
        const key = cleanName.toLowerCase();
        if (!cleanName || seenInvestigations.has(key)) return;
        seenInvestigations.add(key);
        result.investigations.push(cleanName);
    };
    rows.forEach((row) => {
        row.items.forEach((item) => {
            if (item.collectionName === "Package") {
                const pkg = packageMap.get(item.id);
                const memberKeys = pkg ? memberKeysByPackage.get(String(pkg._id)) : null;
                if (memberKeys && [...memberKeys].some((key) => includedKeys.has(key))) pushInvestigation(pkg.packageName);
                return;
            }
            if (!row.accepted) return;
            if (item.collectionName === "testSchema") {
                const doc = testsMap.get(item.id);
                if (doc && includedKeys.has(`test_${doc._id}`)) pushInvestigation(doc.Short_name || doc.Name);
            } else if (item.collectionName === "addPannel") {
                const doc = panelsMap.get(item.id);
                if (doc && includedKeys.has(`panel_${doc._id}`)) pushInvestigation(doc.name);
            }
        });
    });

    return result;
}

const getbarcodebooking = asyncHandler(async (req, res) => {
    const cleanBarcodeId = String(req.body?.barcodeId || "").trim();
    const tid = req.user.tenantId._id;

    if (!cleanBarcodeId) {
        return res.status(400).json({ message: "Barcode ID is required." });
    }

    const data = await getbarcodetestsandpanels(tid, cleanBarcodeId);

    return res.status(200).json(data);
})
async function getbarcodetestsandpanels(tid, barcodeId) {
    const cleanBarcodeId = String(barcodeId || "").trim();

    const barcodeBooking = await newBooking.findOne(
        {
            tenantId: tid,
            "tableData.barcodeId": cleanBarcodeId,
            status: { $ne: "cancelled" }
        }
    )

    if (!barcodeBooking) {
        throw new Error("booking not found");
    }

    if (barcodeBooking.status == "cancelled") {
        throw new Error("this booking is already cancelled");
    }

    // Check tableData
    if (!barcodeBooking.tableData || barcodeBooking.tableData.length === 0) {
        throw new Error("No table data found for this booking");
    }

    const barcodeobject = barcodeBooking.tableData.find(
        (item) => String(item?.barcodeId || "").trim() === cleanBarcodeId
    );

    if (!barcodeobject) {
        throw new Error("Barcode not found in this booking");
    }

    // Same resolver as Enter Result (getbarcodeTests): the popup lists exactly
    // what THIS barcode adds to Enter Result once it is accepted, and the same
    // list is stored with the acceptance.
    const scopeRows = buildBarcodeScopeRows(barcodeBooking.tableData, [{ barcode: cleanBarcodeId }]);
    const scope = await resolveBarcodeScope(tid, scopeRows);

    const allNames = [];
    const testObjectsMap = new Map();
    scopeRows.forEach((row, index) => {
        if (!row.accepted) return;
        allNames.push(...scope.namesByRow[index]);
        scope.refsByRow[index].forEach((ref) => {
            const key = `${ref.id}_${ref.collectionName}`;
            if (!testObjectsMap.has(key)) testObjectsMap.set(key, ref);
        });
    });

    const testnames = [...new Set(allNames)];
    const testObjects = Array.from(testObjectsMap.values());

    const acceptedDocs = await acceptedBarcode.find({
        tenantId: tid,
        "barcodes.barcode": cleanBarcodeId
    }).select("bookingId barcodes").lean();

    const sameBookingAcceptedDoc = acceptedDocs.find(
        (doc) => doc.bookingId === barcodeBooking.bookingId
    );
    let activeAcceptedDoc = sameBookingAcceptedDoc || null;
    let acceptedInOtherBooking = false;

    if (!activeAcceptedDoc && acceptedDocs.length > 0) {
        const otherBookingIds = acceptedDocs.map((doc) => doc.bookingId).filter(Boolean);
        const activeOtherBooking = await newBooking.findOne({
            tenantId: tid,
            bookingId: { $in: otherBookingIds },
            status: { $nin: ["cancelled", "canceled", "Cancelled", "Canceled"] }
        }).select("bookingId").lean();

        if (activeOtherBooking) {
            activeAcceptedDoc = acceptedDocs.find((doc) => doc.bookingId === activeOtherBooking.bookingId) || null;
            acceptedInOtherBooking = Boolean(activeAcceptedDoc);
        }
    }

    const acceptedEntry = (activeAcceptedDoc?.barcodes || []).find(
        (item) => String(item?.barcode || "").trim() === cleanBarcodeId
    );

    return {
        booking: barcodeBooking,
        bookedtest: barcodeobject.testName,
        message: "barcode bookings retrieved successfully",
        sampletype: barcodeobject.typeOfSample,
        testandpannels: testnames,
        testIds: testObjects,
        barcodeobject,
        isAccepted: Boolean(acceptedEntry),
        acceptedInOtherBooking,
        acceptedAt: acceptedEntry?.createdAt || acceptedEntry?.updatedAt || null
    };
}

const getbarcodetestsandpannels = asyncHandler(async (req, res) => {

    const { barcodeId, tests, sampletype, bookingId } = req.body;

    const barcode = await getBarcodeTestsAndPanelsCore({
        barcodeId,
        tests,
        sampletype
    });

    return res.status(200).json(barcode);
})

async function getBarcodeTestsAndPanelsCore({ barcodeId, tests, sampletype }) {
    const barcode = {};
    const testandpannelArray = [];

    console.log("this is barcodeId", barcodeId, "that is testnames", tests, "sampletype", sampletype);

    if (tests) {
        // let testArray = tests;
        if (tests.includes(",")) {
            let testArray = tests.split(',');
            for (let element of testArray) {
                const testAndPannels = await Package.findOne(
                    { packageName: element },
                    { pannelname: 1, testname: 1, _id: 0 }
                )
                console.log("testAndPannels", testAndPannels);
                if (testAndPannels) {
                    const testsaddedPannels = [...(testAndPannels?.pannelname), ...(testAndPannels?.testname)];
                    for (const tap of testsaddedPannels) {
                        // Check if it's a single test
                        const singleTest = await testSchema.findOne({ Name: tap, sampleType: sampletype });
                        if (singleTest) {
                            testandpannelArray.push(singleTest.Name);
                            continue; // Move to the next item in the loop
                        }

                        // Check if it's a panel
                        const panel = await addPannel.findOne({ name: tap, sample_types: sampletype });
                        if (panel) {
                            testandpannelArray.push(panel.name);
                            continue;
                        }
                    }
                } else {
                    // Check if it's a single test
                    const singleTest = await testSchema.findOne({ Name: element });
                    if (singleTest) {
                        testandpannelArray.push(singleTest.Name);
                    }

                    // Check if it's a panel
                    const panel = await addPannel.findOne({ name: element });
                    if (panel) {
                        testandpannelArray.push(panel.name);
                    }
                }
            };
        } else {
            const testAndPannels = await Package.findOne(
                { packageName: tests },
                { pannelname: 1, testname: 1, _id: 0 }
            )
            console.log("testAndPannels", testAndPannels);

            if (testAndPannels) {
                const testsaddedPannels = [...(testAndPannels?.pannelname), ...(testAndPannels?.testname)];
                for (const tap of testsaddedPannels) {
                    // Check if it's a single test
                    const singleTest = await testSchema.findOne({ Name: tap, sampleType: sampletype });
                    if (singleTest) {
                        testandpannelArray.push(singleTest.Name);
                        continue; // Move to the next item in the loop
                    }

                    // Check if it's a panel
                    const panel = await addPannel.findOne({ name: tap, sample_types: sampletype });
                    if (panel) {
                        testandpannelArray.push(panel.name);
                        continue;
                    }
                }
            } else {
                // Check if it's a single test
                const singleTest = await testSchema.findOne({ Name: tests });
                if (singleTest) {
                    testandpannelArray.push(singleTest.Name);
                }

                // Check if it's a panel
                const panel = await addPannel.findOne({ name: tests });
                if (panel) {
                    testandpannelArray.push(panel.name);
                }
            }
        }
    }

    barcode.barcode = barcodeId;
    barcode.sampleType = sampletype;
    barcode.testandpannelArray = testandpannelArray;

    return barcode;
}

const bookingreportgenOrnot = asyncHandler(async (req, res) => {
    const { bookingid } = req.body

    const updatedisreportready = await newBooking.findOneAndUpdate(
        { bookingId: bookingid }, { isreportready: true }, { new: true }
    )

    if (!updatedisreportready) {
        throw new Error("isreportready not updated");
    }
    // ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â° staff ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ parentUser ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€¹Ã¢â‚¬Â  ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â­ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ notify ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡
    if (req.user.role === 'staff') {
        await User.findByIdAndUpdate(req.user._id, {
            $push: {
                activities: {
                    activityType: "booking_updated",
                    details: {
                        staffId: req.user._id,
                        staffName: req.user.fullName,
                        action: `${req.user.fullName} Marked report as ready`,
                        bookingName: updatedisreportready.patientName,
                        bookingId: updatedisreportready.bookingId,

                    },
                    reference: {
                        model: "Booking",
                        id: updatedisreportready._id
                    },
                    timestamp: new Date()
                }
            }
        });
    }

    return res.status(200).json(new ApiResponse(200, updatedisreportready, "updated isreportready successfully"));
})

const getthirtydayspreviousBookingsController = asyncHandler(async (req, res) => {
    // Calculate the date 30 days ago from today
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    // Retrieve bookings from the last 30 days, sorted by 'createdAt' in descending order
    const bookings = await newBooking.find({
        createdAt: { $gte: thirtyDaysAgo }
    }).sort({ createdAt: -1 });

    if (!bookings || bookings.length === 0) {
        throw new ApiError(404, "No bookings found in the last 30 days");
    }

    return res.status(200).json(new ApiResponse(200, bookings, "Bookings from the last 30 days retrieved successfully"));
});

// Enter Result (labreport): STRICTLY the investigations of the barcodes that
// were accepted on the Samples page - see resolveBarcodeScope(). There is no
// tableData / booking-status fallback: a booking without an accepted barcode
// loads nothing, so un-accepted barcodes can never reach Enter Result.
const getTestNameController = async (req, res) => {
    const { bookingId } = req.body;
    const tid = req.user.tenantId._id;
    const cleanBookingId = String(bookingId ?? "").trim();

    try {
        if (!cleanBookingId) {
            return res.status(400).json({ message: "Booking ID is required." });
        }

        const bookingDoc = await newBooking.findOne({
            tenantId: tid,
            $or: [
                { bookingId: cleanBookingId },
                ...(mongoose.Types.ObjectId.isValid(cleanBookingId) ? [{ _id: cleanBookingId }] : [])
            ]
        }).select("bookingId createdAt tableData status").lean();

        const resolvedBookingId = bookingDoc?.bookingId || cleanBookingId;

        // Every acceptance record of the booking (two barcodes accepted at the
        // same moment can create two records).
        const acceptanceDocs = await acceptedBarcode.find({
            tenantId: tid,
            bookingId: resolvedBookingId
        }).select("bookingId createdAt barcodes").sort({ createdAt: 1 }).lean();

        const acceptedEntries = acceptanceDocs
            .flatMap((doc) => doc.barcodes || [])
            .filter((entry) => String(entry?.barcode ?? "").trim());

        if (acceptedEntries.length === 0) {
            return res.status(404).json({ message: "No accepted samples found for this booking. Please accept the sample barcode(s) from the Samples page first." });
        }

        const scopeRows = buildBarcodeScopeRows(bookingDoc?.tableData || [], acceptedEntries);
        const scope = await resolveBarcodeScope(tid, scopeRows);

        // One entry per accepted barcode with what it contributes (used by the
        // report page for the sample / barcode details and LIS lookup).
        const storedEntryByBarcode = new Map(
            acceptedEntries.map((entry) => [String(entry.barcode).trim(), entry])
        );
        const barcodeEntries = [];
        const barcodeEntryByKey = new Map();
        scopeRows.forEach((row, index) => {
            if (!row.accepted || !row.barcode) return;
            let entry = barcodeEntryByKey.get(row.barcode);
            if (!entry) {
                entry = {
                    barcode: row.barcode,
                    sampleType: row.sampleTypeLabel || storedEntryByBarcode.get(row.barcode)?.sampleType || "",
                    testandpannelArray: [],
                    testIds: []
                };
                barcodeEntryByKey.set(row.barcode, entry);
                barcodeEntries.push(entry);
            }
            scope.namesByRow[index].forEach((name) => {
                if (!entry.testandpannelArray.includes(name)) entry.testandpannelArray.push(name);
            });
            entry.testIds.push(...scope.refsByRow[index]);
        });

        const attachLatestCategory = async (items = []) => {
            const categoryIds = [...new Set(
                items.map((item) => item?.category?._id?.toString()).filter((id) => id && mongoose.Types.ObjectId.isValid(id))
            )].map((id) => new mongoose.Types.ObjectId(id));

            if (categoryIds.length === 0) {
                return items;
            }

            const categories = await categorydb.find({
                _id: { $in: categoryIds },
                tenantId: tid
            }).lean();

            const categoryMap = new Map(categories.map((category) => [category._id.toString(), category]));

            return items.map((item) => ({
                ...item,
                category: categoryMap.get(item?.category?._id?.toString()) || item.category
            }));
        };

        const [singleTestsWithCategory, panelsWithCategory] = await Promise.all([
            attachLatestCategory(scope.singleTests),
            attachLatestCategory(scope.panels)
        ]);

        return res.status(200).json([{
            barcodes: {
                bookingId: resolvedBookingId,
                createdAt: acceptanceDocs[0]?.createdAt,
                barcodes: barcodeEntries
            },
            singleTests: singleTestsWithCategory,
            panels: panelsWithCategory,
            investigations: scope.investigations
        }]);
    } catch (error) {
        console.error("Error fetching barcodes:", error.message);
        return res.status(500).json({ message: "Internal server error." });
    }
};

const getTestNameControllerLegacy = async (req, res) => {
    const { bookingId } = req.body;
    const tid = req.user.tenantId._id;

    // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Declare tracking Sets
    const processedPackages = new Set();
    const processedTests = new Set();
    const processedPanels = new Set();

    try {
        console.log("Received bookingId:", bookingId);

        const barcodes = await acceptedBarcode.findOne({
            tenantId: tid,
            bookingId: bookingId
        });

        if (!barcodes) {
            console.log("no barcodes found");
            return res.status(404).json({ message: "No test and panels found for this booking ID." });
        }

        const barcodeResults = await Promise.all(
            barcodes.barcodes.map(async (element) => {
                const array = await Promise.all(
                    element.testIds.map(async (obj) => {
                        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Handle Test
                        if (obj.collectionName === "testSchema") {
                            const testKey = obj.id.toString();
                            if (processedTests.has(testKey)) {
                                return { singleTests: [], panels: [] };
                            }
                            processedTests.add(testKey);

                            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Find test by _id OR originalTestId + tenantId compulsory
                            const docs = await testSchema.find({
                                $or: [
                                    { _id: obj.id },
                                    { originalTestId: obj.id }
                                ],
                                tenantId: tid
                            });

                            return { singleTests: docs, panels: [] };
                        }

                        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Handle Panel
                        if (obj.collectionName === "addPannel") {
                            const panelKey = obj.id.toString();
                            if (processedPanels.has(panelKey)) {
                                return { singleTests: [], panels: [] };
                            }
                            processedPanels.add(panelKey);

                            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Find panel by _id OR originalPanelId + tenantId compulsory
                            const docs = await addPannel.find({
                                $or: [
                                    { _id: obj.id },
                                    { originalPanelId: obj.id }
                                ],
                                tenantId: tid
                            }).populate({
                                path: 'testsId',
                                match: {
                                    $or: [
                                        { _id: { $exists: true } },
                                        { originalTestId: { $exists: true } }
                                    ],
                                    tenantId: tid
                                }
                            });

                            return { singleTests: [], panels: docs };
                        }

                        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Handle Package
                        if (obj.collectionName === "Package") {
                            const packageKey = `${obj.id}_${element.typeOfSample}`;
                            if (processedPackages.has(packageKey)) {
                                return { singleTests: [], panels: [] };
                            }
                            processedPackages.add(packageKey);

                            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Find package by _id OR originalPackageId + tenantId
                            const doc = await Package.findOne({
                                $or: [
                                    { _id: obj.id },
                                    { originalPackageId: obj.id }
                                ],
                                tenantId: tid
                            })
                                .select('testIds pannelIds')
                                .populate({
                                    path: 'testIds',
                                    match: {
                                        $or: [
                                            { _id: { $exists: true } },
                                            { originalTestId: { $exists: true } }
                                        ],
                                        tenantId: tid
                                    }
                                })
                                .populate({
                                    path: 'pannelIds',
                                    match: {
                                        $or: [
                                            { _id: { $exists: true } },
                                            { originalPanelId: { $exists: true } }
                                        ],
                                        tenantId: tid
                                    }
                                });

                            if (!doc) return { singleTests: [], panels: [] };

                            const packageTestIds = [];
                            const packagePanelIds = [];

                            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Filter tests based on sample type
                            doc.testIds?.forEach(test => {
                                if (test && normalizeSampleType(test.sampleType) === normalizeSampleType(element.typeOfSample)) {
                                    const testKey = test._id.toString();
                                    if (!processedTests.has(testKey)) {
                                        processedTests.add(testKey);
                                        packageTestIds.push(test._id);
                                    }
                                }
                            });

                            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Filter panels based on sample type
                            doc.pannelIds?.forEach(panel => {
                                if (panel && (panel.sample_types || []).some(sampleType => normalizeSampleType(sampleType) === normalizeSampleType(element.typeOfSample))) {
                                    const panelKey = panel._id.toString();
                                    if (!processedPanels.has(panelKey)) {
                                        processedPanels.add(panelKey);
                                        packagePanelIds.push(panel._id);
                                    }
                                }
                            });

                            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Fetch full test documents with condition
                            const packageTests = await testSchema.find({
                                $or: [
                                    { _id: { $in: packageTestIds } },
                                    { originalTestId: { $in: packageTestIds } }
                                ],
                                tenantId: tid
                            });

                            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Fetch full panel documents with populated tests
                            const packagePanels = await addPannel.find({
                                $or: [
                                    { _id: { $in: packagePanelIds } },
                                    { originalPanelId: { $in: packagePanelIds } }
                                ],
                                tenantId: tid
                            }).populate({
                                path: 'testsId',
                                match: {
                                    $or: [
                                        { _id: { $exists: true } },
                                        { originalTestId: { $exists: true } }
                                    ],
                                    tenantId: tid
                                }
                            });

                            return { singleTests: packageTests, panels: packagePanels };
                        }

                        return { singleTests: [], panels: [] };
                    })
                );
                const attachLatestCategory = async (tests, tid) => {
                    const categoryIds = [
                        ...new Set(
                            tests
                                .map(t => t.category?._id)
                                .filter(Boolean)
                                .map(id => id.toString())
                        )
                    ];

                    const categories = await categorydb.find({
                        _id: { $in: categoryIds },
                        tenantId: tid
                    });

                    const categoryMap = new Map(
                        categories.map(cat => [cat._id.toString(), cat])
                    );

                    return tests.map(test => ({
                        ...test._doc,
                        category: categoryMap.get(test.category?._id?.toString()) || test.category
                    }));
                };
                // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Flatten results
                let singleTests = array.flatMap(r => r.singleTests);

                singleTests = await attachLatestCategory(singleTests, tid);
                let panels = array.flatMap(r => r.panels);
                panels = await attachLatestCategory(panels, tid);

                return { barcodes, singleTests, panels };
            })
        );

        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Merge all barcode results
        const mergedResult = barcodeResults.reduce(
            (acc, curr, index) => {
                if (index === 0) {
                    acc.barcodes = curr.barcodes;
                }
                acc.singleTests = [...acc.singleTests, ...curr.singleTests];
                acc.panels = [...acc.panels, ...curr.panels];
                return acc;
            },
            { barcodes: {}, singleTests: [], panels: [] }
        );

        return res.status(200).json([mergedResult]);
    } catch (error) {
        console.error("Error fetching barcodes:", error.message);
        return res.status(500).json({ message: "Internal server error." });
    }
};

const getallbarcodesController = async (req, res) => {

    try {

        // Find barcodes by bookingId
        const barcodes = await acceptedBarcode.find({});

        // Handle case when no data is found
        if (!barcodes) {
            console.log("no barcodes found")
            return res.status(404).json({ message: "No test and panels found for this booking ID." });
        }

        // Return data if found
        return res.status(200).json(barcodes);
    } catch (error) {
        // Handle server errors
        console.error("Error fetching barcodes:", error.message);
        return res.status(500).json({ message: "Internal server error." });
    }
};
// GET: Fetch bookings
const loadBooking = asyncHandler(async (req, res) => {
    try {
        const { status, startDate, endDate, franchiseeId, page = 1, limit = 20 } = req.query;
        const userId = req.user._id;
        const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
        const limitNumber = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
        const skip = (pageNumber - 1) * limitNumber;
        console.log('Query params:', { userId, status, startDate, endDate, franchiseeId, page: pageNumber, limit: limitNumber });

        const query = {};

        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Handle franchiseeId first (priority over userId)
        if (franchiseeId) {
            query.createdBy = franchiseeId;
        } else if (userId) {
            query.createdBy = userId;
        }

        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Add status filter
        const statusQuery = buildBookingStatusQuery(status);
        if (statusQuery) {
            query.status = statusQuery;
        }

        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Add tenant filter
        query.tenantId = req.user.tenantId._id;

        // Handle date range filter
        if (startDate || endDate) {
            query.createdAt = {};

            if (startDate) {
                const parsedStartDate = new Date(startDate);
                if (isNaN(parsedStartDate.getTime())) {
                    return res.status(400).json({
                        success: false,
                        error: 'Invalid start date format'
                    });
                }
                // If date-only string (YYYY-MM-DD), set to start of day
                if (typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate.trim())) {
                    parsedStartDate.setHours(0, 0, 0, 0);
                }
                query.createdAt.$gte = parsedStartDate;
            }

            if (endDate) {
                const parsedEndDate = new Date(endDate);
                if (isNaN(parsedEndDate.getTime())) {
                    return res.status(400).json({
                        success: false,
                        error: 'Invalid end date format'
                    });
                }
                // If date-only string (YYYY-MM-DD), include up to end of that day (23:59:59.999)
                if (typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate.trim())) {
                    parsedEndDate.setHours(23, 59, 59, 999);
                }
                query.createdAt.$lte = parsedEndDate;
            }
        } else {
            // Default to last 24 hours if no dates provided
            const now = new Date();
            const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
            query.createdAt = {
                $gte: yesterday,
                $lte: now
            };
        }

        console.log('Final query:', JSON.stringify(query, null, 2));

        // Fetch bookings from database with pagination
        const [bookings, total] = await Promise.all([
            newBooking.find(query)
                .select(BOOKING_LIST_PROJECTION)
                .populate('createdBy', 'fullName')
                .sort({ createdAt: -1 }) // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Most recent first
                .skip(skip)
                .limit(limitNumber)
                .lean(),
            newBooking.countDocuments(query)
        ]);

        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Return consistent response format with pagination metadata
        res.status(200).json({
            success: true,
            count: bookings.length,
            total,
            page: pageNumber,
            limit: limitNumber,
            totalPages: Math.ceil(total / limitNumber),
            data: bookings
        });

    } catch (error) {
        console.error('Error fetching bookings:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch bookings',
            message: error.message
        });
    }
});

const loadAllBooking = asyncHandler(async (req, res) => {
    try {
        const { userId, franchiseeId, startDate, endDate } = req.query;
        const query = {};

        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Handle userId and franchiseeId properly
        if (franchiseeId) {
            query.createdBy = franchiseeId;
        } else if (userId) {
            query.createdBy = userId;
        }

        query.tenantId = req.user.tenantId._id;

        // Add date filter
        if (startDate || endDate) {
            query.createdAt = {};

            if (startDate) {
                const start = new Date(startDate);
                if (isNaN(start.getTime())) {
                    return res.status(400).json({
                        success: false,
                        error: 'Invalid start date format'
                    });
                }
                if (typeof startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startDate.trim())) {
                    start.setHours(0, 0, 0, 0);
                }
                query.createdAt.$gte = start;
            }

            if (endDate) {
                let end = new Date(endDate);
                if (isNaN(end.getTime())) {
                    return res.status(400).json({
                        success: false,
                        error: 'Invalid end date format'
                    });
                }
                if (typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate.trim())) {
                    end.setHours(23, 59, 59, 999);
                }
                query.createdAt.$lte = end;
            }
        }

        // Fetch bookings from database
        const bookings = await newBooking.find(query)
            .select(BOOKING_LIST_PROJECTION)
            .populate('createdBy', 'fullName')
            .sort({ createdAt: -1 }) // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Most recent first
            .lean();

        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Return consistent response format
        res.status(200).json({
            success: true,
            count: bookings.length,
            data: bookings
        });

    } catch (error) {
        console.error('Error fetching bookings:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch bookings',
            message: error.message
        });
    }
});

const getBookingcontroller = async (req, res) => {
    const { value1 } = req.body;
    const tid = req.user.tenantId._id;

    if (!value1) {
        return res.status(500).json({ message: "something went wrong retry later" });
    }

    const booking = await newBooking.findOne({
        tenantId: tid,
        $or: [
            { bookingId: value1 },
            ...(mongoose.Types.ObjectId.isValid(value1) ? [{ _id: value1 }] : [])
        ]
    }).lean();

    if (!booking) {
        return res.status(404).json({ message: "Booking not found" });
    }

    // Admins may inspect any booking in their tenant. Other portals may only
    // open bookings created by the current portal (staff acts as its parent).
    if (!isAdminActor(req.user) && !canEditBookingCompletely(req.user, booking)) {
        return res.status(403).json({ message: "You are not allowed to access this booking" });
    }

    const acceptedBarcodeDoc = await acceptedBarcode.findOne(
        { tenantId: tid, bookingId: booking.bookingId },
        { barcodes: 1 }
    ).lean();

    booking.acceptedbarcode = (acceptedBarcodeDoc?.barcodes || [])
        .map((item) => item?.barcode)
        .filter(Boolean);

    // Bookings can only have barcodes or tests edited if not cancelled and report not ready
    const isModifiable = booking.status !== "cancelled" && !booking.isreportready;
    booking.canEditTests = isModifiable && (isAdminActor(req.user) || canEditBookingCompletely(req.user, booking));
    booking.canEditBarcodes = isModifiable && (isAdminActor(req.user) || canEditBookingCompletely(req.user, booking));

    try {
        const linkedReport = await reports.findOne(
            { bookingId: booking.bookingId, ...(tid ? { tenantId: tid } : {}) },
            { categorizedPDF: 1, registeredOn: 1, collectedOn: 1, receivedOn: 1, reportedOn: 1 }
        ).lean();
        if (linkedReport) {
            if (typeof booking.categorizedPDF !== "boolean") {
                booking.categorizedPDF = typeof linkedReport.categorizedPDF === "boolean" ? linkedReport.categorizedPDF : true;
            }
            if (!booking.registeredOn && linkedReport.registeredOn) booking.registeredOn = linkedReport.registeredOn;
            if (!booking.collectedOn && linkedReport.collectedOn) booking.collectedOn = linkedReport.collectedOn;
            if (!booking.receivedOn && linkedReport.receivedOn) booking.receivedOn = linkedReport.receivedOn;
            if (!booking.reportedOn && linkedReport.reportedOn) booking.reportedOn = linkedReport.reportedOn;
        } else if (typeof booking.categorizedPDF !== "boolean") {
            booking.categorizedPDF = true;
        }
    } catch (e) {
        if (typeof booking.categorizedPDF !== "boolean") booking.categorizedPDF = true;
    }

    return res.status(200).json(booking);
}

const editBookingController = async (req, res) => {
    try {
        const {
            bookingId, date, time, courierName, courierId, patientName,
            year, gender, patientPhone, doctorName, labName, franchisee,
            clinicalHistory, subFranchisee, savedDoctor, savedLab
        } = req.body;

        let { subFranchiseeId, savedDoctorId, savedLabId } = req.body;

        // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Validate and clean ObjectIds
        const isValidObjectId = (id) => {
            if (!id || id === "null" || id === "undefined") return false;
            return /^[0-9a-fA-F]{24}$/.test(id);
        };

        subFranchiseeId = isValidObjectId(subFranchiseeId) ? subFranchiseeId : null;
        savedDoctorId = isValidObjectId(savedDoctorId) ? savedDoctorId : null;
        savedLabId = isValidObjectId(savedLabId) ? savedLabId : null;

        // ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒâ€šÃ‚Â Pehle purani booking lao
        const booking = await newBooking.findOne({
            bookingId,
            tenantId: req.user.tenantId._id,
        });
        if (!booking) {
            return res.status(404).json({ message: "Booking not found" });
        }

        if (!isAdminActor(req.user) && !canEditBookingCompletely(req.user, booking)) {
            return res.status(403).json({ message: "You are not allowed to edit this booking" });
        }

        let filelink;
        if (req.files && req.files.file && req.files.file.length > 0) {
            const uploadableFilepath = req.files.file[0].path;
            filelink = await uploadOnCloudinary(uploadableFilepath);
        }

        // ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ New values object
        const updates = {
            courierName,
            courierId,
            patientName,
            date,
            time,
            year,
            gender,
            patientPhone,
            doctorName,
            labName,
            franchisee,
            clinicalHistory,
            file: filelink?.url ?? booking.file,
            subFranchisee: subFranchisee || "",
            subFranchiseeId,
            savedDoctor: savedDoctor || "",
            savedDoctorId,
            savedLab: savedLab || "",
            savedLabId
        };

        // ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸Ãƒâ€šÃ‚Â§Ãƒâ€šÃ‚Â  CHANGE TRACKING LOGIC with proper comparison
        let historyLogs = [];

        Object.keys(updates).forEach((field) => {
            let oldValue = booking[field];
            let newValue = updates[field];

            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Skip null/undefined checks - normalize
            if (oldValue === null || oldValue === undefined) oldValue = "";
            if (newValue === null || newValue === undefined) newValue = "";

            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Special handling for Date field
            if (field === 'date') {
                // Convert both to YYYY-MM-DD format for comparison
                const oldDate = oldValue ? new Date(oldValue).toISOString().split('T')[0] : "";
                const newDate = newValue ? new Date(newValue).toISOString().split('T')[0] : "";

                if (oldDate === newDate) {
                    return; // Skip if dates are same
                }

                // Store actual Date objects for history
                oldValue = oldValue ? new Date(oldValue) : "";
                newValue = newValue ? new Date(newValue) : "";
            }

            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ Special handling for ObjectId fields
            else if (field === 'subFranchiseeId' || field === 'savedDoctorId' || field === 'savedLabId') {
                // Convert to string for comparison
                const oldId = oldValue ? oldValue.toString() : "";
                const newId = newValue ? newValue.toString() : "";

                if (oldId === newId) {
                    return; // Skip if IDs are same
                }
            }

            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ String fields - trim and normalize
            else if (typeof oldValue === 'string' && typeof newValue === 'string') {
                oldValue = oldValue.trim();
                newValue = newValue.trim();

                if (oldValue === newValue) {
                    return; // Skip if strings are same
                }
            }

            // ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ General comparison for other fields
            else {
                if (JSON.stringify(oldValue) === JSON.stringify(newValue)) {
                    return; // Skip if values are same
                }
            }

            // ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œÃƒâ€šÃ‚Â Log the change
            historyLogs.push({
                fieldName: field,
                oldValue: booking[field], // Store original value from DB
                newValue: updates[field],  // Store new value from request
                editedById: req.user._id,
                editedByName: req.user.fullName,
                editedAt: new Date()
            });

            booking[field] = updates[field]; // apply change
        });

        // ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸ÃƒÂ¢Ã¢â€šÂ¬Ã…â€œÃƒâ€šÃ‚Â History push only if changes exist
        if (historyLogs.length > 0) {
            booking.editHistory.push(...historyLogs);
        }

        await booking.save();

        // ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸ÃƒÂ¢Ã¢â€šÂ¬Ã‚ÂÃƒÂ¢Ã¢â€šÂ¬Ã‚Â Activity log (staff case)
        if (req.user.role === 'staff' && historyLogs.length > 0) {
            await User.findByIdAndUpdate(req.user._id, {
                $push: {
                    activities: {
                        activityType: "booking_updated",
                        details: {
                            staffId: req.user._id,
                            staffName: req.user.fullName,
                            action: `${req.user.fullName} edited booking fields.`,
                            bookingName: booking.patientName,
                            bookingId: booking.bookingId,
                        },
                        reference: {
                            model: "Booking",
                            id: booking._id
                        },
                        timestamp: new Date()
                    }
                }
            });
        }

        return res.status(200).json({
            message: historyLogs.length > 0 ? "Booking updated successfully" : "No changes detected",
            data: booking,
            changesTracked: historyLogs.length
        });

    } catch (error) {
        console.error("Edit booking error:", error);
        return res.status(500).json({ message: "Server error while updating booking" });
    }
};

const searchit = asyncHandler(async (req, res) => {
    const rawSearch = (req.query.search || '').trim();
    const searchField = (req.query.field || '').trim();
    const statusFilter = (req.query.status || '').trim();
    const requestedUserId = (req.query.userId || '').trim();
    const requestedPage = Number.parseInt(req.query.page, 10);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 100)
        : 10;

    const hasFromDate = Boolean(req.query.fromDate && req.query.fromDate.trim());
    const hasToDate = Boolean(req.query.toDate && req.query.toDate.trim());

    const requestedFromDate = hasFromDate ? new Date(req.query.fromDate) : null;
    const requestedToDate = hasToDate ? new Date(req.query.toDate) : null;

    let fromDate = requestedFromDate && !isNaN(requestedFromDate.getTime()) ? requestedFromDate : null;
    let toDate = requestedToDate && !isNaN(requestedToDate.getTime()) ? requestedToDate : null;

    // Only apply the 24-hour default date filter when NO search query is typed.
    // If a search query (rawSearch) is typed, search across ALL historical dates so matching bookings are never hidden.
    if (!rawSearch && !fromDate && !toDate) {
        fromDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
        toDate = new Date();
    }

    if (toDate) {
        toDate.setHours(23, 59, 59, 999);
    }

    try {
        const andConditions = [];

        // 1. Role-Based Scoping & Security:
        // Admin Users (role === 'admin' or staff of admin): Can search ALL bookings of their own lab (tenant).
        // Franchise / Staff Users: Restricted ONLY to their own tenant and ONLY bookings created by them.
        // This is the critical fix - previously a $or was used which returned every booking in the tenant.
        const userTenantId = req.user?.tenantId?._id || req.user?.tenantId;
        if (!userTenantId) {
            return res.status(403).json({ success: false, message: "This login is not linked to a lab" });
        }
        andConditions.push({ tenantId: userTenantId });

        if (!isAdminActor(req.user)) {
            const actorId = getBookingActorId(req.user);

            // Non-admin users can ONLY see bookings they themselves created (createdBy == current user's actor ID)
            // getBookingActorId returns parentUser for staff, or the user's own _id otherwise
            if (actorId) {
                andConditions.push({ createdBy: actorId });
            }

            // Allow optional explicit userId override via query param (for admin/superadmin viewing a specific user's bookings)
            if (requestedUserId && isAdminActor(req.user)) {
                const userObjectId = mongoose.isValidObjectId(requestedUserId)
                    ? new mongoose.Types.ObjectId(requestedUserId)
                    : requestedUserId;
                andConditions.push({ createdBy: userObjectId });
            }
        } else {
            // Admin actors: optionally scope by a specific userId query param
            if (requestedUserId) {
                const userObjectId = mongoose.isValidObjectId(requestedUserId)
                    ? new mongoose.Types.ObjectId(requestedUserId)
                    : requestedUserId;
                andConditions.push({ createdBy: userObjectId });
            }
        }

        // 2. Date Range Filter:
        // Apply date range filter when specified or defaulted (when search is empty)
        if (fromDate || toDate) {
            const dateQuery = {};
            if (fromDate) dateQuery.$gte = fromDate;
            if (toDate) dateQuery.$lte = toDate;
            andConditions.push({ createdAt: dateQuery });
        }

        // 3. Status Filter:
        // Status values are stored with mixed casing and aliases (pending / Pending,
        // Hold / On Hold, Process ...), so match through the shared alias map.
        if (statusFilter) {
            andConditions.push({ status: buildBookingStatusQuery(statusFilter) || statusFilter });
        }

        // 4. Multi-Field Search Filter:
        // Supports both broad multi-field search and field-specific search via the 'field' query param.
        if (rawSearch) {
            const searchRegex = { $regex: rawSearch, $options: 'i' };

            // Define all searchable fields for broad search
            const allSearchableFields = [
                { bookingId: searchRegex },
                { patientName: searchRegex },
                { patientPhone: searchRegex },
                { doctorName: searchRegex },
                { savedDoctor: searchRegex },           // savedDoctor is a String in the schema
                { savedDoctorId: searchRegex },
                { "tableData.barcodeId": searchRegex },
                { "tableData.testName": searchRegex },
                { labName: searchRegex },
                { franchisee: searchRegex },
                { subFranchisee: searchRegex },
                { createdbyuser: searchRegex },          // createdbyuser is a String in the schema
                { courierId: searchRegex },
                { courierName: searchRegex },
                { clinicalHistory: searchRegex }
            ];

            // Field-specific search: only search the specified field
            const fieldSpecificMap = {
                bookingId: { bookingId: searchRegex },
                barcode: { "tableData.barcodeId": searchRegex },
                testName: { "tableData.testName": searchRegex },
                patientName: { patientName: searchRegex },
                patientPhone: { patientPhone: searchRegex },
                doctorName: { doctorName: searchRegex },
                savedDoctor: { savedDoctor: searchRegex },
                labName: { labName: searchRegex },
                franchisee: { franchisee: searchRegex },
                courierId: { courierId: searchRegex },
                courierName: { courierName: searchRegex },
                createdbyuser: { createdbyuser: searchRegex },
                clinicalHistory: { clinicalHistory: searchRegex }
            };

            if (searchField && fieldSpecificMap[searchField]) {
                // Field-specific search: only match the requested field
                andConditions.push({ $or: [fieldSpecificMap[searchField]] });
            } else {
                // Broad multi-field search across all searchable fields
                andConditions.push({ $or: allSearchableFields });
            }
        }

        const query = andConditions.length > 0 ? { $and: andConditions } : {};

        // Use aggregation pipeline for efficient projection and data transfer
        const aggregationPipeline = [
            { $match: query },
            { $sort: { createdAt: -1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            {
                $project: {
                    _id: 1,
                    bookingId: 1,
                    date: 1,
                    time: 1,
                    patientName: 1,
                    patientPhone: 1,
                    gender: 1,
                    doctorName: 1,
                    savedDoctor: 1,
                    labName: 1,
                    franchisee: 1,
                    clinicalHistory: 1,
                    tableData: 1,
                    total: 1,
                    subFranchisee: 1,
                    savedLab: 1,
                    status: 1,
                    isreportready: 1,
                    discountamount: 1,
                    discountunit: 1,
                    tenantId: 1,
                    createdBy: 1,
                    createdbyuser: 1,
                    createdAt: 1,
                    updatedAt: 1,
                    printAudit: 1
                }
            }
        ];

        // Get count using aggregation for accuracy with the same query
        const countPipeline = [
            { $match: query },
            { $count: "total" }
        ];

        const [countResult, bookings] = await Promise.all([
            newBooking.aggregate(countPipeline),
            newBooking.aggregate(aggregationPipeline)
        ]);

        const total = countResult.length > 0 ? countResult[0].total : 0;

        res.status(200).json({
            bookings,
            total,
            page,
            pageSize: limit,
            totalPages: Math.max(1, Math.ceil(total / limit))
        });
    } catch (error) {
        console.error('Search error in searchit:', error);
        res.status(500).json({ error: 'Failed to fetch bookings.' });
    }
});

const updategeneratedbillvariable = async (req, res) => {
    const { bookingid } = req.params;

    // console.log(bookingid);
    const updateddoc = await newBooking.findOneAndUpdate(
        { bookingId: bookingid, tenantId: req.user.tenantId._id },
        { billGenerated: true },
        { new: true }
    );

    if (!updateddoc) {
        console.log(updateddoc);
        return res.status(501).json("something went wrong! try again");
    }

    // ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â° staff ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ parentUser ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€¹Ã¢â‚¬Â  ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â­ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ notify ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡
    if (req.user.role === 'staff') {
        await User.findByIdAndUpdate(req.user._id, {
            $push: {
                activities: {
                    activityType: "other",
                    details: {
                        staffId: req.user._id,
                        staffName: req.user.fullName,
                        action: `${req.user.fullName} updated billGenerated to true for a booking`,
                        bookingName: updateddoc.patientName,
                        bookingId: updateddoc.bookingId,

                    },
                    reference: {
                        model: "Booking",
                        id: updateddoc._id
                    },
                    timestamp: new Date()
                }
            }
        });
    }

    return res.status(200).json(updateddoc);
}

const HoldBookings = asyncHandler(async (req, res) => {
    let userId;
    if (req.user.role === 'staff') {
        userId = req.user.parentUser
    } else {
        userId = req.user._id
    }
    const tenantId = req.user.tenantId;


    console.log("tenantId:", tenantId._id);
    console.log("createdBy:", userId);

    const HoldBookings = await newBooking.find({
        tenantId: tenantId._id,
        createdBy: userId,
        status: { $in: ["Hold", "clinical"] }
    }).lean();

    if (!HoldBookings || HoldBookings.length === 0) {
        console.log("Hold bookings not found");
        return res.status(200).json(new ApiResponse(200, "empty"));
    }

    // Add messages to each booking
    for (let booking of HoldBookings) {

        const conversation = await Conversation.findOne({
            bookingId: booking.bookingId,
            tenantId: tenantId._id
        });

        if (conversation) {
            console.log("conversation found");

            booking.messages = conversation.messages;
        }
    }

    return res.status(200).json(new ApiResponse(200, HoldBookings, "Hold bookings fetched successfully"));
});

const canceledBookings = asyncHandler(async (req, res) => {
    let userId;
    if (req.user.role === 'staff') {
        userId = req.user.parentUser
    } else {
        userId = req.user._id
    }

    const tenantId = req.user.tenantId;

    console.log("tenantId:", tenantId._id);
    console.log("createdBy:", userId);

    const HoldBookings = await newBooking.find({
        tenantId: tenantId._id,
        createdBy: userId,
        status: "cancelled"
    }).sort({ createdAt: -1 }).lean();

    if (!HoldBookings || HoldBookings.length === 0) {
        console.log("Hold bookings not found");
        return res.status(200).json(new ApiResponse(200, "empty"));
    }

    // Add messages to each booking
    for (let booking of HoldBookings) {

        const conversation = await Conversation.findOne({
            bookingId: booking.bookingId,
            tenantId: tenantId._id
        });

        if (conversation) {
            console.log("conversation found");

            booking.messages = conversation.messages;
        }
    }

    return res.status(200).json(new ApiResponse(200, HoldBookings, "Hold bookings fetched successfully"));
});

const countBookingsForAllTenants = asyncHandler(async (req, res) => {
    try {
        // Aggregate booking counts and join tenant details
        const bookingCounts = await testSchema.aggregate([
            { $group: { _id: "$tenantId", count: { $sum: 1 } } },
            {
                $lookup: {
                    from: "tenants", // MongoDB collection name (plural, lowercase)
                    localField: "_id",
                    foreignField: "_id",
                    as: "tenantDetails"
                }
            },
            { $unwind: "$tenantDetails" }
        ]);
        res.status(200).json(bookingCounts);
    } catch (error) {
        console.error("Error counting bookings for tenants:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});


// URL parameter ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ bookingId ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â²ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¨ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â²ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¿ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â
const DeleteBookingByParamsController = asyncHandler(async (req, res) => {
    try {
        const { bookingId } = req.params;
        const tenantId = req.user.tenantId;
        // Validate bookingId
        if (!bookingId) {
            return res.status(400).json({ message: "Booking ID is required" });
        }

        // Find and delete the booking
        const deletedBooking = await newBooking.findOneAndDelete({
            tenantId: tenantId._id,
            bookingId: bookingId
        });

        if (!deletedBooking) {
            return res.status(404).json({ message: "Booking not found" });
        }

        // ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬ÂÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â° staff ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¾ parentUser ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¹ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥Ãƒâ€¹Ã¢â‚¬Â  ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¹ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â¸ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â­ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ notify ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¢ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤Ãƒâ€šÃ‚Â°ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¥ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¡ÃƒÆ’Ã‚Â Ãƒâ€šÃ‚Â¤ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡
        if (req.user.role === 'staff') {
            await User.findByIdAndUpdate(req.user._id, {
                $push: {
                    activities: {
                        activityType: "booking_deleted",
                        details: {
                            staffId: req.user._id,
                            staffName: req.user.fullName,
                            action: `${req.user.fullName} updated deleted a booking`,
                            bookingName: deletedBooking.patientName,
                            bookingId: bookingId,

                        },
                        reference: {
                            model: "Booking",
                            id: deletedBooking._id
                        },
                        timestamp: new Date()
                    }
                }
            });
        }
        res.status(200).json({
            success: true,
            message: "Booking deleted successfully",
            deletedBooking: deletedBooking
        });

    } catch (err) {
        console.error("Booking deletion failed:", err);
        return res.status(500).json({
            message: "Failed to delete booking",
            error: process.env.NODE_ENV === 'development' ? err.message : undefined
        });
    }
});

const getAllCancelledBookingsController = asyncHandler(async (req, res) => {
    const { page = 1, limit = 50 } = req.query;
    const {
        regNo,
        patientName,
        gender,
        patientPhone,
        labName,
        status,
        franchisee,
        barcode
    } = req.body;

    const skip = (page - 1) * limit;

    let query = {
        tenantId: req.user.tenantId._id,
        status: { $in: ["cancelled", "canceled"] }
    };
    if (!isAdminActor(req.user)) {
        query.createdBy = { $in: getActorCreatedByValues(req.user) };
    }

    // Apply basic filters
    if (regNo) query.bookingId = { $regex: regNo, $options: 'i' };
    if (patientName) query.patientName = { $regex: patientName, $options: 'i' };
    if (gender) query.gender = { $regex: gender, $options: 'i' };
    if (patientPhone) query.patientPhone = { $regex: patientPhone, $options: 'i' };
    if (labName) query.labName = { $regex: labName, $options: 'i' };
    if (status) query.status = { $regex: status, $options: 'i' };
    if (franchisee) query.createdbyuser = { $regex: franchisee, $options: 'i' };

    // Handle barcode filter
    if (barcode) {
        const barcodeDocs = await acceptedBarcode.find(
            { "barcodes.barcode": { $regex: barcode, $options: 'i' } },
            { bookingId: 1 }
        ).lean();

        if (barcodeDocs.length > 0) {
            const bookingIds = barcodeDocs.map(doc => doc.bookingId);
            query.bookingId = { $in: bookingIds };
        } else {
            return res.status(200).json({
                bookings: [],
                total: 0,
                page: parseInt(page),
                limit: parseInt(limit),
            });
        }
    }

    // Fetch bookings with pagination
    const bookings = await newBooking
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean();

    const total = await newBooking.countDocuments(query);

    // Process barcodes and LIS data for current page bookings
    if (bookings.length > 0) {
        const bookingIds = bookings.map(b => b.bookingId);

        // Fetch barcodes for current page
        const barcodeData = await acceptedBarcode.find(
            { bookingId: { $in: bookingIds } },
            { bookingId: 1, barcodes: 1 }
        ).lean();

        // Create barcode map
        const barcodeMap = new Map();
        const allBarcodeIds = []; // Collect all barcode IDs for LIS check

        barcodeData.forEach(doc => {
            const barcodes = (doc.barcodes || []).map((b) => ({
                barcode: b?.barcode || "",
                sampleType: b?.sampleType || ""
            })).filter((b) => b.barcode);
            barcodeMap.set(doc.bookingId, barcodes);
            allBarcodeIds.push(...barcodes.map((b) => b.barcode));
        });

        // Check LIS data availability for all barcodes in one query
        let lisAvailabilityMap = new Map();

        if (allBarcodeIds.length > 0) {
            const lisDataDocs = await lisdata.find(
                { "lisData.sample_id": { $in: allBarcodeIds } },
                { "lisData.sample_id": 1 }
            ).lean();

            // Create a set of barcodes that have LIS data for O(1) lookup
            const barcodesWithLis = new Set(
                lisDataDocs.map(doc => doc.lisData?.sample_id).filter(Boolean)
            );

            // Map each barcode to its LIS availability
            allBarcodeIds.forEach(barcodeId => {
                lisAvailabilityMap.set(barcodeId, barcodesWithLis.has(barcodeId));
            });
        }

        // Attach barcodes and LIS status to each booking
        bookings.forEach(booking => {
            const bookingBarcodes = barcodeMap.get(booking.bookingId) || [];

            // Create detailed barcode status array
            const barcodeDetails = bookingBarcodes.map(({ barcode, sampleType }) => ({
                barcode,
                sampleType,
                isLisPresent: lisAvailabilityMap.get(barcode) || false
            }));

            // Backward compatibility - keep old format
            booking.acceptedbarcode = bookingBarcodes.map(({ barcode }) => barcode);

            // New detailed format
            booking.barcodeDetails = barcodeDetails;

            // Overall LIS status - true if ANY barcode has LIS data
            booking.isLisPresent = barcodeDetails.length > 0
                ? barcodeDetails.some(detail => detail.isLisPresent === true)
                : false;

            // Additional stats
            booking.lisStats = {
                total: barcodeDetails.length,
                withLis: barcodeDetails.filter(d => d.isLisPresent).length,
                withoutLis: barcodeDetails.filter(d => !d.isLisPresent).length
            };
        });
    }

    return res.status(200).json({
        bookings,
        total,
        page: parseInt(page),
        limit: parseInt(limit),
    });
});

export {
    canceledBookings,
    loadAllBooking,
    loadBooking,
    NewBookingcontroller,
    allBookingsController,
    getAllBookingsController,
    getAdminListBookingsController,
    updatebookingstatus,
    getbarcodebooking,
    bookingreportgenOrnot,
    getthirtydayspreviousBookingsController,
    getbarcodetestsandpannels,
    rejectBookingcontroller,
    deleteBarcode,
    getTestNameController,
    getBookingcontroller,
    editBookingController,
    CompleteBookingcontroller,
    statusBookingcontroller,
    searchit,
    findbookingId,
    getallbarcodesController,
    updategeneratedbillvariable,
    HoldBookings,
    editbookingbookedtests,
    editBookingBarcodes,
    getDashboardDataController,
    countBookingsForAllTenants,
    DeleteBookingByParamsController,
    SearchBookingController,
    cancelBookingController,
    getAllCancelledBookingsController,
    bulkBookingsController
}
