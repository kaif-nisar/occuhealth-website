import mongoose from "mongoose";
import { User } from "../models/user.model.js";
import { newBooking } from "../models/NewBooking.model.js";
import { Target } from "../models/target.model.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/apiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { resolveSalesHierarchy } from "../services/salesHierarchy.service.js";
import {
    evaluateReportWalletAccess,
    sendReportWalletBlocked,
    summarizeBookingWallets,
    REPORT_GUARD_CODES,
    WALLET_CHECK_FAILED_MESSAGE
} from "../services/reportDownloadGuard.service.js";

/**
 * 1. GET /api/v1/sales/hierarchy
 * Returns user profile, sales designation, subordinate counts, and full tree structure.
 */
export const getSalesHierarchy = asyncHandler(async (req, res) => {
    const targetUserId = req.query.userId || req.user._id;
    const hierarchy = await resolveSalesHierarchy(targetUserId, req.user.tenantId?._id);

    return res.status(200).json(
        new ApiResponse(200, hierarchy, "Sales hierarchy retrieved successfully")
    );
});

/**
 * 2. GET /api/v1/sales/business-analytics
 * Real-time business analytics for Sales Team (matching Franchisee Business portal):
 * Target quotas vs achieved, Revenue, Patient samples, Tests, Tube types breakdown,
 * daily averages, timeline trend, and downline breakdown table.
 */
export const getSalesBusinessAnalytics = asyncHandler(async (req, res) => {
    const authTenantId = req.user.tenantId?._id?.toString() || req.user.tenantId?.toString();
    if (!authTenantId) {
        throw new ApiError(400, "Tenant context is missing");
    }
    const tenantObjectId = new mongoose.Types.ObjectId(authTenantId);

    const {
        period = 'month', // 'today', 'week', 'month', 'all', 'custom'
        startDate,
        endDate,
        month, // 'YYYY-MM'
        filterType = 'all', // 'all', 'rsm', 'asm', 'th', 'franchisee'
        filterId,
        targetUserId,
        tz // viewer's UTC offset, e.g. '+05:30' (used for day boundaries in the timeline)
    } = req.query;

    const now = new Date();
    const currentMonthStr = now.toISOString().slice(0, 7);
    const targetMonth = (typeof month === 'string' && /^\d{4}-\d{2}$/.test(month)) ? month : currentMonthStr;

    // Viewer timezone as a Mongo-compatible offset string; only applied when the client sends it
    const viewerTz = (typeof tz === 'string' && /^[+-](0\d|1[0-4]):[0-5]\d$/.test(tz)) ? tz : null;

    // Exact instants sent by the client (ISO with time, e.g. 2026-12-02T07:28:14.120Z).
    // The client computes them in the viewer's own timezone, with the end = the moment
    // the filter was applied, so the result covers everything up to that moment.
    const parseInstant = (v) => {
        if (typeof v !== 'string' || !v.includes('T')) return null;
        const d = new Date(v);
        return isNaN(d.getTime()) ? null : d;
    };
    const exactStart = parseInstant(startDate);
    const exactEnd = parseInstant(endDate);

    // 1. Date Range Computation
    let rangeStart;
    let rangeEnd = new Date();
    let daysCount = 30;

    if (exactEnd && (exactStart || period === 'all')) {
        // live=1 -> the range ends "now": use the server clock so a lagging client clock
        // can't cut off the latest bookings. Otherwise never look into the future.
        const isLive = req.query.live === '1';
        rangeEnd = (isLive || exactEnd.getTime() > now.getTime()) ? now : exactEnd;
        rangeStart = exactStart || new Date(0);
        if (rangeStart.getTime() > rangeEnd.getTime()) {
            throw new ApiError(400, "Start date must be before end date");
        }
        if (period === 'all') {
            daysCount = Math.max(1, Math.ceil((rangeEnd.getTime() - new Date('2024-01-01').getTime()) / (1000 * 60 * 60 * 24)));
        } else {
            daysCount = Math.max(1, Math.ceil((rangeEnd.getTime() - rangeStart.getTime()) / (1000 * 60 * 60 * 24)));
        }
    } else if (period === 'today') {
        rangeStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        rangeEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        daysCount = 1;
    } else if (period === 'week') {
        const d7 = new Date(now);
        d7.setDate(d7.getDate() - 6);
        rangeStart = new Date(d7.getFullYear(), d7.getMonth(), d7.getDate(), 0, 0, 0, 0);
        daysCount = 7;
    } else if (period === 'month') {
        if (month) {
            const [y, m] = month.split('-').map(Number);
            rangeStart = new Date(y, m - 1, 1, 0, 0, 0, 0);
            const lastDayDate = new Date(y, m, 0);
            if (month === currentMonthStr) {
                rangeEnd = now;
                daysCount = Math.max(1, now.getDate());
            } else {
                rangeEnd = new Date(y, m, 0, 23, 59, 59, 999);
                daysCount = lastDayDate.getDate();
            }
        } else {
            rangeStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
            rangeEnd = now;
            daysCount = Math.max(1, now.getDate());
        }
    } else if (period === 'all') {
        // All time: beginning of system till now
        rangeStart = new Date(0);
        rangeEnd = now;
        daysCount = Math.max(1, Math.ceil((rangeEnd.getTime() - new Date('2024-01-01').getTime()) / (1000 * 60 * 60 * 24)));
    } else if (period === 'custom') {
        if (startDate) {
            const pStart = new Date(startDate);
            rangeStart = isNaN(pStart.getTime()) ? new Date(now.getFullYear(), now.getMonth(), 1) : new Date(pStart.setHours(0, 0, 0, 0));
        } else {
            rangeStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
        }

        if (endDate) {
            const pEnd = new Date(endDate);
            rangeEnd = isNaN(pEnd.getTime()) ? now : new Date(pEnd.setHours(23, 59, 59, 999));
        } else {
            rangeEnd = now;
        }

        const diffMs = rangeEnd.getTime() - rangeStart.getTime();
        daysCount = Math.max(1, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
    } else {
        const d30 = new Date(now);
        d30.setDate(d30.getDate() - 29);
        rangeStart = new Date(d30.getFullYear(), d30.getMonth(), d30.getDate(), 0, 0, 0, 0);
        daysCount = 30;
    }

    // 2. Resolve Sales Hierarchy
    const effectiveUserId = targetUserId || req.user._id;
    const hierarchy = await resolveSalesHierarchy(effectiveUserId, authTenantId);

    // 3. Resolve Target Franchisee Scope & Scoped User based on filters
    let activeFranchiseeIds = [];
    let scopedUser = null;
    let effectiveTargetAmount = 0;

    if (filterType === 'franchisee' && filterId && mongoose.Types.ObjectId.isValid(filterId)) {
        activeFranchiseeIds = [new mongoose.Types.ObjectId(filterId)];
        const franDoc = await User.findById(filterId).select('_id fullName username clinicName role bookingWallet phoneNo monthlySalesTarget').lean();
        if (franDoc) {
            scopedUser = {
                _id: franDoc._id,
                name: franDoc.clinicName || franDoc.fullName,
                username: franDoc.username,
                designation: franDoc.role || 'franchisee',
                phoneNo: franDoc.phoneNo,
                walletBalance: franDoc.bookingWallet || 0,
                monthlySalesTarget: franDoc.monthlySalesTarget || 0
            };
            if (franDoc.monthlySalesTarget) {
                effectiveTargetAmount = Number(franDoc.monthlySalesTarget);
            }
        }
    } else if (filterType === 'th' && filterId && mongoose.Types.ObjectId.isValid(filterId)) {
        const subHierarchy = await resolveSalesHierarchy(filterId, authTenantId);
        activeFranchiseeIds = subHierarchy.flatIds.franchiseeIds;
        scopedUser = {
            _id: subHierarchy.user._id,
            name: subHierarchy.user.fullName,
            username: subHierarchy.user.username,
            designation: 'TH',
            phoneNo: subHierarchy.user.phoneNo,
            monthlySalesTarget: subHierarchy.user.monthlySalesTarget || 200000,
            franchisees: subHierarchy.downline?.franchisees || []
        };
        effectiveTargetAmount = Number(subHierarchy.user.monthlySalesTarget || 200000);
    } else if (filterType === 'asm' && filterId && mongoose.Types.ObjectId.isValid(filterId)) {
        const subHierarchy = await resolveSalesHierarchy(filterId, authTenantId);
        activeFranchiseeIds = subHierarchy.flatIds.franchiseeIds;
        scopedUser = {
            _id: subHierarchy.user._id,
            name: subHierarchy.user.fullName,
            username: subHierarchy.user.username,
            designation: 'ASM',
            phoneNo: subHierarchy.user.phoneNo,
            monthlySalesTarget: subHierarchy.user.monthlySalesTarget || 0,
            ths: subHierarchy.downline?.ths || []
        };
        effectiveTargetAmount = Number(subHierarchy.user.monthlySalesTarget || 0);
    } else if (filterType === 'rsm' && filterId && mongoose.Types.ObjectId.isValid(filterId)) {
        const subHierarchy = await resolveSalesHierarchy(filterId, authTenantId);
        activeFranchiseeIds = subHierarchy.flatIds.franchiseeIds;
        scopedUser = {
            _id: subHierarchy.user._id,
            name: subHierarchy.user.fullName,
            username: subHierarchy.user.username,
            designation: 'RSM',
            phoneNo: subHierarchy.user.phoneNo,
            monthlySalesTarget: subHierarchy.user.monthlySalesTarget || 0,
            asms: subHierarchy.downline?.asms || []
        };
        effectiveTargetAmount = Number(subHierarchy.user.monthlySalesTarget || 0);
    } else {
        // 'all' -> all franchisees in hierarchy
        activeFranchiseeIds = hierarchy.flatIds.franchiseeIds;
    }

    const activeFranchiseeObjectIds = activeFranchiseeIds.map(id => new mongoose.Types.ObjectId(id));
    const activeFranchiseeStringIds = activeFranchiseeIds.map(id => id.toString());
    const matchIds = [...activeFranchiseeObjectIds, ...activeFranchiseeStringIds];

    // 4. Fetch Monthly Targets for the active franchisees & user target
    const targetDocs = await Target.find({
        tenantId: tenantObjectId,
        month: targetMonth,
        franchiseeId: { $in: activeFranchiseeObjectIds }
    }).lean();

    const targetMap = new Map();
    targetDocs.forEach(t => {
        targetMap.set(t.franchiseeId.toString(), t);
    });

    let defaultTargetPerLab = 200000;
    let totalTargetAmount = 0;

    if (effectiveTargetAmount > 0) {
        totalTargetAmount = effectiveTargetAmount;
    } else if (filterType === 'all') {
        if (hierarchy.user.monthlySalesTarget && hierarchy.user.monthlySalesTarget > 0) {
            totalTargetAmount = Number(hierarchy.user.monthlySalesTarget);
        } else if (hierarchy.level === 'ASM' && hierarchy.downline?.ths?.length > 0) {
            totalTargetAmount = hierarchy.downline.ths.reduce((acc, t) => acc + (Number(t.monthlySalesTarget) || defaultTargetPerLab), 0);
        } else if (hierarchy.level === 'RSM' && hierarchy.downline?.asms?.length > 0) {
            totalTargetAmount = hierarchy.downline.asms.reduce((acc, a) => acc + (Number(a.monthlySalesTarget) || 500000), 0);
        } else if (hierarchy.level === 'TH') {
            totalTargetAmount = Number(hierarchy.user.monthlySalesTarget) || defaultTargetPerLab;
        } else {
            activeFranchiseeObjectIds.forEach(fId => {
                const t = targetMap.get(fId.toString());
                totalTargetAmount += t?.amount !== undefined ? Number(t.amount) : defaultTargetPerLab;
            });
        }
    } else {
        activeFranchiseeObjectIds.forEach(fId => {
            const t = targetMap.get(fId.toString());
            totalTargetAmount += t?.amount !== undefined ? Number(t.amount) : defaultTargetPerLab;
        });
    }

    // 5. Booking Aggregation from newBooking
    let bookingAggregates = {
        byFranchisee: [],
        dailyTimeline: [],
        tubeTypes: [],
        topTests: []
    };

    if (activeFranchiseeObjectIds.length > 0) {
        const bookingMatch = {
            tenantId: tenantObjectId,
            status: { $ne: 'cancelled' },
            $or: [
                { createdBy: { $in: matchIds } },
                { subFranchiseeId: { $in: matchIds } }
            ]
        };

        if (period === 'all') {
            if (exactEnd) {
                bookingMatch.$and = [
                    {
                        $or: [
                            { createdAt: { $lte: rangeEnd } },
                            { $and: [{ createdAt: { $exists: false } }, { date: { $lte: rangeEnd } }] }
                        ]
                    }
                ];
            }
        } else {
            bookingMatch.$and = [
                {
                    $or: [
                        { createdAt: { $gte: rangeStart, $lte: rangeEnd } },
                        {
                            $and: [
                                { createdAt: { $exists: false } },
                                { date: { $gte: rangeStart, $lte: rangeEnd } }
                            ]
                        }
                    ]
                }
            ];
        }

        const aggregationResult = await newBooking.aggregate([
            { $match: bookingMatch },
            {
                $project: {
                    total: { $ifNull: ["$total", 0] },
                    createdBy: 1,
                    subFranchiseeId: 1,
                    bookingDate: { $ifNull: ["$createdAt", "$date"] },
                    tableData: { $ifNull: ["$tableData", []] }
                }
            },
            {
                $addFields: {
                    franchiseeRef: {
                        $cond: [
                            { $in: ["$subFranchiseeId", matchIds] },
                            "$subFranchiseeId",
                            "$createdBy"
                        ]
                    },
                    tubeCount: {
                        $cond: [
                            { $gt: [{ $size: "$tableData" }, 0] },
                            { $size: "$tableData" },
                            1
                        ]
                    },
                    testCount: {
                        $cond: [
                            { $gt: [{ $size: "$tableData" }, 0] },
                            { $size: "$tableData" },
                            1
                        ]
                    }
                }
            },
            {
                $facet: {
                    byFranchisee: [
                        {
                            $group: {
                                _id: "$franchiseeRef",
                                totalRevenue: { $sum: "$total" },
                                sampleCount: { $sum: 1 },
                                tubeCount: { $sum: "$tubeCount" },
                                testCount: { $sum: "$testCount" },
                                lastBooking: { $max: "$bookingDate" }
                            }
                        }
                    ],
                    dailyTimeline: [
                        {
                            $group: {
                                // Group by the viewer's calendar day when their timezone is known
                                _id: viewerTz
                                    ? {
                                        year: { $year: { date: "$bookingDate", timezone: viewerTz } },
                                        month: { $month: { date: "$bookingDate", timezone: viewerTz } },
                                        day: { $dayOfMonth: { date: "$bookingDate", timezone: viewerTz } }
                                    }
                                    : {
                                        year: { $year: "$bookingDate" },
                                        month: { $month: "$bookingDate" },
                                        day: { $dayOfMonth: "$bookingDate" }
                                    },
                                revenue: { $sum: "$total" },
                                samples: { $sum: 1 },
                                tubes: { $sum: "$tubeCount" },
                                tests: { $sum: "$testCount" }
                            }
                        },
                        { $sort: { "_id.year": 1, "_id.month": 1, "_id.day": 1 } }
                    ],
                    tubeTypes: [
                        { $unwind: "$tableData" },
                        {
                            $project: {
                                sampleType: {
                                    $trim: {
                                        input: { $ifNull: ["$tableData.typeOfSample", "General / Plain"] }
                                    }
                                }
                            }
                        },
                        {
                            $group: {
                                _id: {
                                    $cond: [
                                        { $or: [{ $eq: ["$sampleType", ""] }, { $eq: ["$sampleType", null] }] },
                                        "General / Plain",
                                        "$sampleType"
                                    ]
                                },
                                count: { $sum: 1 }
                            }
                        },
                        { $sort: { count: -1 } },
                        { $limit: 8 }
                    ],
                    topTests: [
                        { $unwind: "$tableData" },
                        {
                            $project: {
                                testName: {
                                    $trim: {
                                        input: { $ifNull: ["$tableData.testName", "Routine Test"] }
                                    }
                                }
                            }
                        },
                        {
                            $group: {
                                _id: {
                                    $cond: [
                                        { $or: [{ $eq: ["$testName", ""] }, { $eq: ["$testName", null] }] },
                                        "Routine Test",
                                        "$testName"
                                    ]
                                },
                                count: { $sum: 1 }
                            }
                        },
                        { $sort: { count: -1 } },
                        { $limit: 10 }
                    ]
                }
            }
        ]);

        if (aggregationResult && aggregationResult[0]) {
            bookingAggregates = aggregationResult[0];
        }
    }

    // 6. Calculate Totals & Averages
    let totalRevenue = 0;
    let totalSamples = 0;
    let totalTubes = 0;
    let totalTests = 0;

    const franchiseeSalesMap = new Map();

    bookingAggregates.byFranchisee.forEach(item => {
        const idKey = item._id ? item._id.toString() : '';
        totalRevenue += Number(item.totalRevenue || 0);
        totalSamples += Number(item.sampleCount || 0);
        totalTubes += Number(item.tubeCount || 0);
        totalTests += Number(item.testCount || 0);

        franchiseeSalesMap.set(idKey, item);
    });

    const avgRevenuePerDay = daysCount > 0 ? (totalRevenue / daysCount) : 0;
    const avgSamplesPerDay = daysCount > 0 ? (totalSamples / daysCount) : 0;
    const avgTestsPerDay = daysCount > 0 ? (totalTests / daysCount) : 0;
    const avgTubesPerDay = daysCount > 0 ? (totalTubes / daysCount) : 0;
    const avgTicketSize = totalSamples > 0 ? (totalRevenue / totalSamples) : 0;
    const avgTubesPerSample = totalSamples > 0 ? (totalTubes / totalSamples) : 0;
    const avgTestsPerSample = totalSamples > 0 ? (totalTests / totalSamples) : 0;

    const achievementPct = totalTargetAmount > 0 ? Math.min(Math.round((totalRevenue / totalTargetAmount) * 100), 1000) : 0;
    const deficitAmount = Math.max(0, totalTargetAmount - totalRevenue);

    // 7. Format Daily Timeline with Cumulative Revenue & Run-Rate
    let runningRevenue = 0;
    const dailyTargetRunRate = daysCount > 0 ? Math.round(totalTargetAmount / daysCount) : 0;

    const formattedTimeline = bookingAggregates.dailyTimeline.map(item => {
        const pad = n => String(n).padStart(2, '0');
        const dateStr = `${item._id.year}-${pad(item._id.month)}-${pad(item._id.day)}`;
        const rev = Number(item.revenue || 0);
        runningRevenue += rev;
        return {
            date: dateStr,
            revenue: rev,
            cumulativeRevenue: runningRevenue,
            targetBenchmark: dailyTargetRunRate,
            samples: Number(item.samples || 0),
            tubes: Number(item.tubes || 0),
            tests: Number(item.tests || 0)
        };
    });

    // 8. Build Downline Performance Table & Target Comparison based on designation & active filter
    let breakdownRows = [];
    let targetComparison = [];
    const desig = hierarchy.user.salesDesignation;

    // Helper to sum stats for a list of franchisee IDs
    const getStatsForFranchiseeIds = (fIds = []) => {
        let rev = 0, samp = 0, tubes = 0, tests = 0, targetAmt = 0;
        fIds.forEach(id => {
            const key = id.toString();
            const b = franchiseeSalesMap.get(key);
            if (b) {
                rev += Number(b.totalRevenue || 0);
                samp += Number(b.sampleCount || 0);
                tubes += Number(b.tubeCount || 0);
                tests += Number(b.testCount || 0);
            }
            const t = targetMap.get(key);
            targetAmt += t?.amount !== undefined ? Number(t.amount) : defaultTargetPerLab;
        });
        const pct = targetAmt > 0 ? Math.round((rev / targetAmt) * 100) : 0;
        return { revenue: rev, bookings: samp, samples: samp, tubes, tests, target: targetAmt, achievementPct: pct };
    };

    // Scenario A: Scoped specifically to a TH (either viewed by ASM/RSM/ZSM/Admin or drilldown)
    if (filterType === 'th' && scopedUser?.franchisees) {
        breakdownRows = scopedUser.franchisees.map(f => {
            const stats = getStatsForFranchiseeIds([f._id]);
            const bookingData = franchiseeSalesMap.get(f._id.toString());
            return {
                id: f._id,
                name: f.fullName,
                clinicName: f.clinicName || f.fullName,
                username: f.username,
                designation: f.role || 'franchisee',
                phoneNo: f.phoneNo,
                walletBalance: Number(f.bookingWallet || 0),
                isWalletPositive: Number(f.bookingWallet || 0) >= 0,
                lastBookingDate: bookingData?.lastBooking || null,
                ...stats
            };
        });

        targetComparison = [
            {
                id: scopedUser._id,
                name: scopedUser.name,
                designation: 'TH',
                target: totalTargetAmount,
                revenue: totalRevenue,
                achievementPct,
                deficit: deficitAmount,
                bookings: totalSamples,
                samples: totalSamples,
                tubes: totalTubes,
                tests: totalTests,
                labsCount: scopedUser.franchisees.length
            }
        ];
    }
    // Scenario B: Scoped specifically to an ASM
    else if (filterType === 'asm' && scopedUser?.ths) {
        breakdownRows = scopedUser.ths.map(th => {
            const thFrans = (th.franchisees || []).map(f => f._id);
            const stats = getStatsForFranchiseeIds(thFrans);
            const thTarget = Number(th.monthlySalesTarget || defaultTargetPerLab);
            const pct = thTarget > 0 ? Math.round((stats.revenue / thTarget) * 100) : 0;
            return {
                id: th._id,
                name: th.fullName,
                username: th.username,
                designation: 'TH',
                phoneNo: th.phoneNo,
                subordinateCount: `${thFrans.length} Labs Tagged`,
                target: thTarget,
                revenue: stats.revenue,
                bookings: stats.samples,
                samples: stats.samples,
                tubes: stats.tubes,
                tests: stats.tests,
                achievementPct: pct,
                deficit: Math.max(0, thTarget - stats.revenue)
            };
        });
        targetComparison = breakdownRows.map(r => ({ ...r }));
    }
    // Scenario C: ZSM view of RSMs
    else if (desig === 'ZSM' && hierarchy.downline?.rsms) {
        breakdownRows = hierarchy.downline.rsms.map(rsm => {
            let rsmFrans = [];
            (rsm.asms || []).forEach(asm => {
                (asm.ths || []).forEach(th => {
                    (th.franchisees || []).forEach(f => rsmFrans.push(f._id));
                });
            });
            const stats = getStatsForFranchiseeIds(rsmFrans);
            const rsmTarget = Number(rsm.monthlySalesTarget || 1500000);
            const pct = rsmTarget > 0 ? Math.round((stats.revenue / rsmTarget) * 100) : 0;
            return {
                id: rsm._id,
                name: rsm.fullName,
                username: rsm.username,
                designation: 'RSM',
                phoneNo: rsm.phoneNo,
                subordinateCount: `${rsm.asmCount || 0} ASMs • ${rsm.thCount || 0} THs • ${rsmFrans.length} Labs`,
                target: rsmTarget,
                revenue: stats.revenue,
                bookings: stats.samples,
                samples: stats.samples,
                tubes: stats.tubes,
                tests: stats.tests,
                achievementPct: pct,
                deficit: Math.max(0, rsmTarget - stats.revenue)
            };
        });
        targetComparison = breakdownRows.map(r => ({ ...r }));
    }
    // Scenario D: RSM view of ASMs
    else if (desig === 'RSM' && hierarchy.downline?.asms) {
        breakdownRows = hierarchy.downline.asms.map(asm => {
            let asmFrans = [];
            (asm.ths || []).forEach(th => {
                (th.franchisees || []).forEach(f => asmFrans.push(f._id));
            });
            const stats = getStatsForFranchiseeIds(asmFrans);
            const asmTarget = Number(asm.monthlySalesTarget || 500000);
            const pct = asmTarget > 0 ? Math.round((stats.revenue / asmTarget) * 100) : 0;
            return {
                id: asm._id,
                name: asm.fullName,
                username: asm.username,
                designation: 'ASM',
                phoneNo: asm.phoneNo,
                subordinateCount: `${asm.thCount || 0} THs • ${asmFrans.length} Labs`,
                target: asmTarget,
                revenue: stats.revenue,
                bookings: stats.samples,
                samples: stats.samples,
                tubes: stats.tubes,
                tests: stats.tests,
                achievementPct: pct,
                deficit: Math.max(0, asmTarget - stats.revenue)
            };
        });
        targetComparison = breakdownRows.map(r => ({ ...r }));
    }
    // Scenario E: ASM view of THs (Aggregated default)
    else if (desig === 'ASM' && hierarchy.downline?.ths) {
        breakdownRows = hierarchy.downline.ths.map(th => {
            const thFrans = (th.franchisees || []).map(f => f._id);
            const stats = getStatsForFranchiseeIds(thFrans);
            const thTarget = Number(th.monthlySalesTarget || defaultTargetPerLab);
            const pct = thTarget > 0 ? Math.round((stats.revenue / thTarget) * 100) : 0;
            return {
                id: th._id,
                name: th.fullName,
                username: th.username,
                designation: 'TH',
                phoneNo: th.phoneNo,
                subordinateCount: `${thFrans.length} Labs Tagged`,
                target: thTarget,
                revenue: stats.revenue,
                bookings: stats.samples,
                samples: stats.samples,
                tubes: stats.tubes,
                tests: stats.tests,
                achievementPct: pct,
                deficit: Math.max(0, thTarget - stats.revenue)
            };
        });
        targetComparison = breakdownRows.map(r => ({ ...r }));
    }
    // Scenario F: TH level or individual Franchisee list
    else {
        const franchiseeList = hierarchy.downline?.franchisees || hierarchy.allFranchisees || [];
        breakdownRows = franchiseeList.map(f => {
            const stats = getStatsForFranchiseeIds([f._id]);
            const bookingData = franchiseeSalesMap.get(f._id.toString());
            return {
                id: f._id,
                name: f.fullName,
                clinicName: f.clinicName || f.fullName,
                username: f.username,
                designation: f.role || 'franchisee',
                phoneNo: f.phoneNo,
                walletBalance: Number(f.bookingWallet || 0),
                isWalletPositive: Number(f.bookingWallet || 0) >= 0,
                lastBookingDate: bookingData?.lastBooking || null,
                ...stats
            };
        });

        targetComparison = [
            {
                id: hierarchy.user._id,
                name: hierarchy.user.fullName,
                designation: 'TH',
                target: totalTargetAmount,
                revenue: totalRevenue,
                achievementPct,
                deficit: deficitAmount,
                bookings: totalSamples,
                samples: totalSamples,
                tubes: totalTubes,
                tests: totalTests,
                labsCount: franchiseeList.length
            }
        ];
    }

    return res.status(200).json(
        new ApiResponse(200, {
            user: hierarchy.user,
            scopedUser: scopedUser || null,
            counts: hierarchy.counts,
            period,
            month: targetMonth,
            daysCount,
            range: {
                start: period === 'all' ? null : rangeStart,
                end: rangeEnd
            },
            scope: {
                filterType,
                filterId: filterId || 'all',
                totalLabsInScope: activeFranchiseeObjectIds.length,
                scopedName: scopedUser?.name || 'All Managed Units'
            },
            kpis: {
                targetAmount: totalTargetAmount,
                totalRevenue,
                achievementPct,
                deficitAmount,
                totalBookings: totalSamples,
                totalSamples,
                totalTests,
                totalTubes,
                avgRevenuePerDay: Math.round(avgRevenuePerDay),
                avgSamplesPerDay: Number(avgSamplesPerDay.toFixed(1)),
                avgTestsPerDay: Number(avgTestsPerDay.toFixed(1)),
                avgTubesPerDay: Number(avgTubesPerDay.toFixed(1)),
                avgTicketSize: Math.round(avgTicketSize),
                avgTubesPerSample: Number(avgTubesPerSample.toFixed(1)),
                avgTestsPerSample: Number(avgTestsPerSample.toFixed(1))
            },
            timeline: formattedTimeline,
            targetLine: {
                targetAmount: totalTargetAmount,
                dailyTargetRunRate,
                achievedAmount: totalRevenue,
                deficitAmount,
                achievementPct
            },
            targetComparison,
            tubeTypes: bookingAggregates.tubeTypes || [],
            topTests: bookingAggregates.topTests || [],
            breakdownRows
        }, "Sales business analytics retrieved successfully")
    );
});

/**
 * 3. GET /api/v1/sales/downline-options
 * Returns available units to select when creating/editing ZSM, RSM, ASM, TH.
 */
export const getAvailableDownlines = asyncHandler(async (req, res) => {
    const { designation } = req.query;
    const tid = req.user.tenantId?._id || req.user.tenantId;

    if (!designation) {
        throw new ApiError(400, "Designation parameter is required (TH, ASM, RSM, ZSM)");
    }

    const upperDesig = designation.toUpperCase();

    // When creating TH -> Return all Franchisees / Sub-Franchisees / Super-Franchisees
    if (upperDesig === 'TH') {
        const franchisees = await User.find({
            tenantId: tid,
            role: { $in: ['franchisee', 'subFranchisee', 'superFranchisee'] },
            isActive: true
        })
        .select('_id fullName username email phoneNo clinicName bookingWallet address city state role createdBy')
        .sort({ fullName: 1 })
        .lean();

        // Also check if any are currently assigned to another TH
        const existingTHs = await User.find({
            tenantId: tid,
            salesDesignation: 'TH',
            isActive: true
        }).select('_id fullName assignedFranchisees').lean();

        const assignedMap = new Map();
        existingTHs.forEach(th => {
            (th.assignedFranchisees || []).forEach(fId => {
                assignedMap.set(fId.toString(), { thId: th._id, thName: th.fullName });
            });
        });

        const options = franchisees.map(f => ({
            _id: f._id,
            name: f.fullName,
            username: f.username,
            clinicName: f.clinicName || f.fullName,
            phoneNo: f.phoneNo,
            city: f.city || '',
            role: f.role,
            walletBalance: f.bookingWallet || 0,
            alreadyAssignedTo: assignedMap.get(f._id.toString()) || null
        }));

        return res.status(200).json(
            new ApiResponse(200, { type: 'FRANCHISEE', options }, "Franchisees list retrieved successfully")
        );
    }

    // When creating ASM -> Return all THs
    if (upperDesig === 'ASM') {
        const thDocs = await User.find({
            tenantId: tid,
            role: 'staff',
            salesDesignation: 'TH',
            isActive: true
        })
        .select('_id fullName username email phoneNo assignedFranchisees parentSalesUser monthlySalesTarget')
        .sort({ fullName: 1 })
        .lean();

        const options = thDocs.map(th => ({
            _id: th._id,
            name: th.fullName,
            username: th.username,
            phoneNo: th.phoneNo,
            designation: 'TH',
            franchiseeCount: (th.assignedFranchisees || []).length,
            assignedFranchisees: th.assignedFranchisees || [],
            parentSalesUser: th.parentSalesUser || null
        }));

        return res.status(200).json(
            new ApiResponse(200, { type: 'TH', options }, "Team Heads retrieved successfully")
        );
    }

    // When creating RSM -> Return all ASMs
    if (upperDesig === 'RSM') {
        const asmDocs = await User.find({
            tenantId: tid,
            role: 'staff',
            salesDesignation: 'ASM',
            isActive: true
        })
        .select('_id fullName username email phoneNo assignedStaff parentSalesUser monthlySalesTarget')
        .sort({ fullName: 1 })
        .lean();

        const options = asmDocs.map(asm => ({
            _id: asm._id,
            name: asm.fullName,
            username: asm.username,
            phoneNo: asm.phoneNo,
            designation: 'ASM',
            thCount: (asm.assignedStaff || []).length,
            assignedStaff: asm.assignedStaff || [],
            parentSalesUser: asm.parentSalesUser || null
        }));

        return res.status(200).json(
            new ApiResponse(200, { type: 'ASM', options }, "Area Sales Managers retrieved successfully")
        );
    }

    // When creating ZSM -> Return all RSMs
    if (upperDesig === 'ZSM') {
        const rsmDocs = await User.find({
            tenantId: tid,
            role: 'staff',
            salesDesignation: 'RSM',
            isActive: true
        })
        .select('_id fullName username email phoneNo assignedStaff parentSalesUser monthlySalesTarget')
        .sort({ fullName: 1 })
        .lean();

        const options = rsmDocs.map(rsm => ({
            _id: rsm._id,
            name: rsm.fullName,
            username: rsm.username,
            phoneNo: rsm.phoneNo,
            designation: 'RSM',
            asmCount: (rsm.assignedStaff || []).length,
            assignedStaff: rsm.assignedStaff || [],
            parentSalesUser: rsm.parentSalesUser || null
        }));

        return res.status(200).json(
            new ApiResponse(200, { type: 'RSM', options }, "Regional Sales Managers retrieved successfully")
        );
    }

    return res.status(400).json(new ApiResponse(400, null, "Invalid sales designation specified"));
});

/**
 * 4. GET /api/v1/sales/my-franchisees
 * Returns accessible franchisees list for the logged-in sales user (for Booking dropdown & filters).
 */
export const getMySalesFranchisees = asyncHandler(async (req, res) => {
    const hierarchy = await resolveSalesHierarchy(req.user);
    const franchiseeIds = hierarchy.flatIds.franchiseeIds;

    const franchisees = await User.find({
        _id: { $in: franchiseeIds }
    })
    .select('_id fullName username email phoneNo clinicName bookingWallet isActive role address city')
    .sort({ fullName: 1 })
    .lean();

    return res.status(200).json(
        new ApiResponse(200, franchisees, "Franchisees retrieved successfully")
    );
});

/**
 * 5. GET /api/v1/sales/bookings
 * Returns bookings belonging to the sales user's tagged franchisees with wallet balance & report eligibility.
 */
export const getSalesBookings = asyncHandler(async (req, res) => {
    const hierarchy = await resolveSalesHierarchy(req.user);
    const franchiseeIds = hierarchy.flatIds.franchiseeIds;

    if (!franchiseeIds.length) {
        return res.status(200).json(
            new ApiResponse(200, { bookings: [], total: 0, page: 1, limit: 20 }, "No franchisees tagged")
        );
    }

    const {
        page = 1,
        limit = 20,
        search = '',
        franchiseeId,
        fromDate,
        toDate,
        status
    } = req.query;

    const pageNumber = Math.max(1, parseInt(page, 10));
    const limitNumber = Math.min(100, Math.max(1, parseInt(limit, 10)));
    const skip = (pageNumber - 1) * limitNumber;

    let targetFranchiseeIds = franchiseeIds;
    if (franchiseeId && mongoose.Types.ObjectId.isValid(franchiseeId)) {
        targetFranchiseeIds = [new mongoose.Types.ObjectId(franchiseeId)];
    }

    const matchIds = [
        ...targetFranchiseeIds.map(id => new mongoose.Types.ObjectId(id)),
        ...targetFranchiseeIds.map(id => id.toString())
    ];

    const matchQuery = {
        tenantId: req.user.tenantId?._id || req.user.tenantId,
        status: { $ne: 'cancelled' },
        $or: [
            { createdBy: { $in: matchIds } },
            { subFranchiseeId: { $in: matchIds } }
        ]
    };

    if (status) {
        matchQuery.status = status;
    }

    if (fromDate || toDate) {
        const dateQuery = {};
        if (fromDate) dateQuery.$gte = new Date(fromDate);
        if (toDate) {
            const endD = new Date(toDate);
            endD.setHours(23, 59, 59, 999);
            dateQuery.$lte = endD;
        }
        matchQuery.createdAt = dateQuery;
    }

    if (search) {
        matchQuery.$or = [
            { bookingId: { $regex: search, $options: 'i' } },
            { patientName: { $regex: search, $options: 'i' } },
            { patientPhone: { $regex: search, $options: 'i' } },
            { doctorName: { $regex: search, $options: 'i' } },
            { "tableData.barcodeId": { $regex: search, $options: 'i' } },
            { "tableData.testName": { $regex: search, $options: 'i' } }
        ];
    }

    const [total, rawBookings] = await Promise.all([
        newBooking.countDocuments(matchQuery),
        newBooking.find(matchQuery)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limitNumber)
            // subFranchiseeId has no `ref` in the schema, so the model must be named here
            // or populate silently leaves the raw ObjectId (and the wallet reads as 0).
            .populate({ path: 'subFranchiseeId', model: User, select: 'fullName username clinicName bookingWallet role parentRole' })
            .populate('createdBy', 'fullName username clinicName bookingWallet role parentRole')
            .lean()
    ]);

    // Map bookings and attach franchisee wallet & report download eligibility.
    // Same rule as the download routes: every wallet tied to the booking must be ₹0 or above.
    const processedBookings = rawBookings.map(b => {
        const billedTo = b.subFranchiseeId && b.subFranchiseeId._id ? b.subFranchiseeId : null;
        const placedBy = b.createdBy && b.createdBy._id ? b.createdBy : null;
        const fran = billedTo || placedBy || {};
        const walletSummary = summarizeBookingWallets([
            { account: billedTo, relation: 'billed' },
            { account: placedBy, relation: 'placed' }
        ]);
        const canDownload = walletSummary.canDownload;
        const walletBal = walletSummary.block ? walletSummary.block.walletBalance : walletSummary.primaryWalletBalance;

        return {
            _id: b._id,
            bookingId: b.bookingId,
            patientName: b.patientName,
            age: b.age,
            year: b.year,
            gender: b.gender,
            patientPhone: b.patientPhone,
            doctorName: b.doctorName || b.savedDoctor?.doctorName || 'Self',
            total: b.total || 0,
            status: b.status,
            createdAt: b.createdAt || b.date,
            tests: (b.tableData || []).map(t => ({
                testName: t.testName,
                barcodeId: t.barcodeId,
                sampleType: t.typeOfSample
            })),
            franchisee: {
                _id: fran._id,
                fullName: fran.fullName || b.createdbyuser || 'Lab',
                username: fran.username || '',
                clinicName: fran.clinicName || fran.fullName || '',
                walletBalance: walletBal,
                isPositive: canDownload
            },
            canDownloadReport: canDownload,
            walletBlock: walletSummary.block,
            isreportready: b.isreportready || false,
            isSignedOff: Boolean(
                b.isSignedOff ||
                (b.signedBy && typeof b.signedBy === 'string' && b.signedBy.trim() !== '' && b.signedBy !== 'null') ||
                b.signOff === true ||
                b.signOff === 'true'
            ),
            signedBy: b.signedBy || ''
        };
    });

    return res.status(200).json(
        new ApiResponse(200, {
            bookings: processedBookings,
            total,
            page: pageNumber,
            limit: limitNumber,
            totalPages: Math.ceil(total / limitNumber)
        }, "Bookings retrieved successfully")
    );
});

/**
 * 6. GET /api/v1/sales/check-report-eligibility/:bookingId
 * Pre-flight for the download modal. Uses the same rule the download routes
 * enforce (see reportDownloadGuard.service.js): blocked while any wallet tied
 * to the booking is negative. Accepts the booking _id or the display booking ID.
 */
export const checkSalesReportEligibility = asyncHandler(async (req, res) => {
    const { bookingId } = req.params;

    if (!bookingId) {
        throw new ApiError(400, "Booking ID is required");
    }

    let result;
    try {
        const tenantId = req.user.tenantId?._id || req.user.tenantId || null;
        result = await evaluateReportWalletAccess([bookingId], { tenantId });
    } catch (error) {
        console.error("[checkSalesReportEligibility] wallet check failed:", error?.message);
        return sendReportWalletBlocked(res, {
            statusCode: 503,
            code: REPORT_GUARD_CODES.UNVERIFIED,
            message: WALLET_CHECK_FAILED_MESSAGE
        });
    }

    if (!result.allowed) {
        return sendReportWalletBlocked(res, result);
    }

    return res.status(200).json(
        new ApiResponse(200, {
            allowed: true,
            walletBalance: result.walletBalance,
            franchiseeName: result.franchiseeName
        }, "Report download allowed")
    );
});

/**
 * 7. POST /api/v1/sales/assign-target
 * Set monthly target for any sales staff.
 */
export const assignSalesTarget = asyncHandler(async (req, res) => {
    const { staffId, monthlySalesTarget } = req.body;

    if (!staffId || monthlySalesTarget === undefined) {
        throw new ApiError(400, "staffId and monthlySalesTarget are required");
    }

    const updatedUser = await User.findByIdAndUpdate(
        staffId,
        { monthlySalesTarget: Number(monthlySalesTarget) },
        { new: true }
    ).select('_id fullName username salesDesignation monthlySalesTarget');

    if (!updatedUser) {
        throw new ApiError(404, "Sales staff member not found");
    }

    return res.status(200).json(
        new ApiResponse(200, updatedUser, "Sales target assigned successfully")
    );
});

/**
 * 8. GET /api/v1/sales/all-sales-staff
 * Returns all sales personnel in tenant for management and review.
 */
export const getAllSalesStaff = asyncHandler(async (req, res) => {
    const tid = req.user.tenantId?._id || req.user.tenantId;

    const staffList = await User.find({
        tenantId: tid,
        role: 'staff',
        $or: [
            { staffType: 'sales' },
            { salesDesignation: { $in: ['ZSM', 'RSM', 'ASM', 'TH'] } }
        ]
    })
    .select('_id fullName username email phoneNo staffType salesDesignation assignedFranchisees assignedStaff parentSalesUser monthlySalesTarget isActive createdAt')
    .sort({ salesDesignation: 1, fullName: 1 })
    .lean();

    // Populate downline counts
    const enrichedList = staffList.map(s => {
        let downlineCount = 0;
        let downlineType = '';
        if (s.salesDesignation === 'TH') {
            downlineCount = (s.assignedFranchisees || []).length;
            downlineType = 'Franchisees';
        } else if (s.salesDesignation === 'ASM') {
            downlineCount = (s.assignedStaff || []).length;
            downlineType = 'THs';
        } else if (s.salesDesignation === 'RSM') {
            downlineCount = (s.assignedStaff || []).length;
            downlineType = 'ASMs';
        } else if (s.salesDesignation === 'ZSM') {
            downlineCount = (s.assignedStaff || []).length;
            downlineType = 'RSMs';
        }

        return {
            ...s,
            downlineCount,
            downlineType
        };
    });

    return res.status(200).json(
        new ApiResponse(200, enrichedList, "Sales staff retrieved successfully")
    );
});

