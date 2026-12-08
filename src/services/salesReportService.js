const ExcelJS = require("exceljs");
const cron = require("node-cron");
const nodemailer = require("nodemailer");
const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");

const TIME_ZONE = "Asia/Kolkata";
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CUSTOM_RANGE_DAYS = 366;
const MAX_EXCEL_ORDER_ROWS = 25_000;
let dailyTask;
let monthlyTask;

const getDateParts = (date, timeZone = TIME_ZONE) => {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(date);
    return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
};

const formatDateParts = ({ year, month, day }) => `${year}-${month}-${day}`;

const isValidDateString = (value) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day;
};

const localDateToUtc = (dateString) => {
    if (!isValidDateString(dateString)) {
        throw new Error("Dates must use the valid YYYY-MM-DD format.");
    }
    const [year, month, day] = dateString.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day) - 330 * 60 * 1000);
};

const addCalendarDays = (dateString, days) => {
    const [year, month, day] = dateString.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day + days));
    return formatDateParts({
        year: String(date.getUTCFullYear()),
        month: String(date.getUTCMonth() + 1).padStart(2, "0"),
        day: String(date.getUTCDate()).padStart(2, "0"),
    });
};

const getDailyPeriod = (dateString) => {
    if (!isValidDateString(dateString)) {
        throw new Error("A valid report date in YYYY-MM-DD format is required.");
    }
    const start = localDateToUtc(dateString);
    const end = localDateToUtc(addCalendarDays(dateString, 1));
    return { start, end, startDate: dateString, endDate: dateString };
};

const getMonthlyPeriod = (monthString) => {
    if (typeof monthString !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthString)) {
        throw new Error("Month must use the YYYY-MM format.");
    }
    const [year, month] = monthString.split("-").map(Number);
    const startDate = `${monthString}-01`;
    const nextMonth = new Date(Date.UTC(year, month, 1));
    const endDate = formatDateParts({
        year: String(nextMonth.getUTCFullYear()),
        month: String(nextMonth.getUTCMonth() + 1).padStart(2, "0"),
        day: "01",
    });
    return {
        start: localDateToUtc(startDate),
        end: localDateToUtc(endDate),
        startDate,
        endDate: addCalendarDays(endDate, -1),
    };
};

const getPreviousDailyPeriod = (now = new Date()) => {
    const today = formatDateParts(getDateParts(now));
    return getDailyPeriod(addCalendarDays(today, -1));
};

const getPreviousMonthlyPeriod = (now = new Date()) => {
    const { year, month } = getDateParts(now);
    const previousMonth = new Date(Date.UTC(Number(year), Number(month) - 2, 1));
    const previousMonthString = `${previousMonth.getUTCFullYear()}-${String(previousMonth.getUTCMonth() + 1).padStart(2, "0")}`;
    return getMonthlyPeriod(previousMonthString);
};

const getCustomPeriod = (startDate, endDate) => {
    if (!isValidDateString(startDate) || !isValidDateString(endDate)) {
        throw new Error("Start and end dates must be valid YYYY-MM-DD dates.");
    }
    if (startDate > endDate) {
        throw new Error("The start date must be on or before the end date.");
    }
    const endExclusiveDate = localDateToUtc(addCalendarDays(endDate, 1));
    const start = localDateToUtc(startDate);
    const dayCount = (endExclusiveDate.getTime() - start.getTime()) / DAY_MS;
    if (dayCount > MAX_CUSTOM_RANGE_DAYS) {
        throw new Error(`Custom reports are limited to ${MAX_CUSTOM_RANGE_DAYS} days.`);
    }
    return {
        start,
        end: endExclusiveDate,
        startDate,
        endDate,
    };
};

const objectIdDateRange = (start, end) => ({
    $or: [
        { createdAt: { $gte: start, $lt: end } },
        {
            _id: {
                $gte: ObjectId.createFromTime(Math.floor(start.getTime() / 1000)),
                $lt: ObjectId.createFromTime(Math.floor(end.getTime() / 1000)),
            },
        },
    ],
});

const toNumber = (field) => ({
    $convert: { input: field, to: "double", onError: 0, onNull: 0 },
});

const reportStages = (period) => {
    const stages = [];
    if (period) stages.push({ $match: objectIdDateRange(period.start, period.end) });
    stages.push(
        {
            $addFields: {
                salesReportDate: {
                    $cond: [
                        { $eq: [{ $type: "$createdAt" }, "date"] },
                        "$createdAt",
                        { $convert: { input: "$_id", to: "date", onError: null, onNull: null } },
                    ],
                },
                salesTotal: toNumber("$total"),
                salesRefund: toNumber("$refund.amount"),
                salesUnits: {
                    $reduce: {
                        input: { $ifNull: ["$items", []] },
                        initialValue: 0,
                        in: { $add: ["$$value", toNumber("$$this.quantity")] },
                    },
                },
            },
        },
        ...(period ? [{
            $match: {
                salesReportDate: { $gte: period.start, $lt: period.end },
            },
        }] : []),
        {
            $addFields: {
                salesOnlineOrder: {
                    $and: [
                        { $eq: ["$paymentMethod", "razorpay"] },
                        { $in: ["$paymentStatus", ["paid", "partially_refunded", "refunded"]] },
                    ],
                },
                salesCodOrder: {
                    $and: [
                        { $eq: ["$paymentMethod", "cod"] },
                        { $eq: ["$orderStatus", "delivered"] },
                    ],
                },
                salesEffectiveRefund: {
                    $cond: [
                        { $eq: ["$paymentStatus", "refunded"] },
                        { $max: ["$salesRefund", "$salesTotal"] },
                        "$salesRefund",
                    ],
                },
            },
        },
        {
            $addFields: {
                salesNet: { $max: [{ $subtract: ["$salesTotal", "$salesEffectiveRefund"] }, 0] },
                salesEligible: {
                    $and: [
                        { $ne: ["$orderStatus", "cancelled"] },
                        { $or: ["$salesOnlineOrder", "$salesCodOrder"] },
                    ],
                },
                salesRefunded: {
                    $or: [
                        { $in: ["$paymentStatus", ["partially_refunded", "refunded"]] },
                        { $eq: ["$refund.status", "processed"] },
                    ],
                },
            },
        },
    );
    return stages;
};

const summaryGroup = () => ({
    $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        totalRevenue: { $sum: { $cond: ["$salesEligible", "$salesNet", 0] } },
        realizedOrders: {
            $sum: {
                $cond: [{ $and: ["$salesEligible", { $gt: ["$salesNet", 0] }] }, 1, 0],
            },
        },
        totalProductsSold: {
            $sum: {
                $cond: [{ $and: ["$salesEligible", { $gt: ["$salesNet", 0] }] }, "$salesUnits", 0],
            },
        },
        pendingOrders: {
            $sum: { $cond: [{ $in: ["$orderStatus", ["placed", "processing", "shipped"]] }, 1, 0] },
        },
        cancelledOrders: { $sum: { $cond: [{ $eq: ["$orderStatus", "cancelled"] }, 1, 0] } },
        successfulOnlinePayments: {
            $sum: {
                $cond: [
                    { $and: [{ $eq: ["$paymentMethod", "razorpay"] }, { $in: ["$paymentStatus", ["paid", "partially_refunded", "refunded"]] }] },
                    1,
                    0,
                ],
            },
        },
        codRevenue: { $sum: { $cond: [{ $and: ["$salesCodOrder", { $ne: ["$orderStatus", "cancelled"] }] }, "$salesNet", 0] } },
        onlineRevenue: { $sum: { $cond: [{ $and: ["$salesOnlineOrder", { $ne: ["$orderStatus", "cancelled"] }] }, "$salesNet", 0] } },
        refundedOrders: { $sum: { $cond: ["$salesRefunded", 1, 0] } },
        refundedAmount: { $sum: { $cond: ["$salesRefunded", "$salesEffectiveRefund", 0] } },
    },
});

const dateStringExpression = (unit) => ({
    $dateToString: {
        format: unit === "year" ? "%Y" : unit === "month" ? "%Y-%m" : "%Y-%m-%d",
        date: "$salesReportDate",
        timezone: TIME_ZONE,
    },
});

const trendFacet = (start, unit, end) => [
    { $match: { salesReportDate: { $gte: start, $lt: end } } },
    {
        $group: {
            _id: dateStringExpression(unit),
            revenue: { $sum: { $cond: ["$salesEligible", "$salesNet", 0] } },
            orders: { $sum: 1 },
            realizedOrders: {
                $sum: {
                    $cond: [{ $and: ["$salesEligible", { $gt: ["$salesNet", 0] }] }, 1, 0],
                },
            },
            productsSold: {
                $sum: {
                    $cond: [{ $and: ["$salesEligible", { $gt: ["$salesNet", 0] }] }, "$salesUnits", 0],
                },
            },
            codRevenue: { $sum: { $cond: [{ $and: ["$salesCodOrder", { $ne: ["$orderStatus", "cancelled"] }] }, "$salesNet", 0] } },
            onlineRevenue: { $sum: { $cond: [{ $and: ["$salesOnlineOrder", { $ne: ["$orderStatus", "cancelled"] }] }, "$salesNet", 0] } },
        },
    },
    { $sort: { _id: 1 } },
];

const realizedMatch = {
    salesEligible: true,
    salesNet: { $gt: 0 },
};

const productPerformanceFacet = (limit) => [
    { $match: realizedMatch },
    { $unwind: "$items" },
    {
        $addFields: {
            salesLineQuantity: toNumber("$items.quantity"),
            salesLineGross: {
                $ifNull: [
                    {
                        $convert: {
                            input: "$items.total",
                            to: "double",
                            onError: null,
                            onNull: null,
                        },
                    },
                    { $multiply: [toNumber("$items.price"), toNumber("$items.quantity")] },
                ],
            },
        },
    },
    {
        $group: {
            _id: { productId: "$items.productId", orderId: "$_id" },
            name: { $first: "$items.name" },
            quantity: { $sum: "$salesLineQuantity" },
            gross: { $sum: "$salesLineGross" },
            orderTotal: { $first: "$salesTotal" },
            netTotal: { $first: "$salesNet" },
        },
    },
    {
        $group: {
            _id: "$_id.productId",
            name: { $first: "$name" },
            quantitySold: { $sum: "$quantity" },
            salesAmount: {
                $sum: {
                    $multiply: [
                        "$gross",
                        { $cond: [{ $gt: ["$orderTotal", 0] }, { $divide: ["$netTotal", "$orderTotal"] }, 0] },
                    ],
                },
            },
            orderCount: { $sum: 1 },
        },
    },
    { $sort: { quantitySold: -1, salesAmount: -1 } },
    { $limit: limit },
];

const categoryPerformanceFacet = (limit) => [
    { $match: realizedMatch },
    { $unwind: "$items" },
    {
        $addFields: {
            salesLineQuantity: toNumber("$items.quantity"),
            salesLineGross: {
                $ifNull: [
                    { $convert: { input: "$items.total", to: "double", onError: null, onNull: null } },
                    { $multiply: [toNumber("$items.price"), toNumber("$items.quantity")] },
                ],
            },
        },
    },
    {
        $lookup: {
            from: "Products",
            let: { productId: "$items.productId" },
            pipeline: [
                { $match: { $expr: { $eq: [{ $toString: "$_id" }, { $toString: "$$productId" }] } } },
                { $project: { category_id: 1 } },
            ],
            as: "salesProduct",
        },
    },
    {
        $lookup: {
            from: "Cateogry",
            let: { categoryId: { $arrayElemAt: ["$salesProduct.category_id", 0] } },
            pipeline: [
                { $match: { $expr: { $eq: [{ $toString: "$_id" }, { $toString: "$$categoryId" }] } } },
                { $project: { CateogryName: 1 } },
            ],
            as: "salesCategory",
        },
    },
    {
        $group: {
            _id: {
                orderId: "$_id",
                category: { $ifNull: [{ $arrayElemAt: ["$salesCategory.CateogryName", 0] }, "Uncategorized"] },
            },
            quantity: { $sum: "$salesLineQuantity" },
            gross: { $sum: "$salesLineGross" },
            orderTotal: { $first: "$salesTotal" },
            netTotal: { $first: "$salesNet" },
        },
    },
    {
        $group: {
            _id: "$_id.category",
            quantitySold: { $sum: "$quantity" },
            salesAmount: {
                $sum: {
                    $multiply: [
                        "$gross",
                        { $cond: [{ $gt: ["$orderTotal", 0] }, { $divide: ["$netTotal", "$orderTotal"] }, 0] },
                    ],
                },
            },
            orderCount: { $sum: 1 },
        },
    },
    { $sort: { quantitySold: -1, salesAmount: -1 } },
    { $limit: limit },
];

const formatSummary = (summary = {}) => {
    const totalRevenue = Number(summary.totalRevenue || 0);
    const realizedOrders = Number(summary.realizedOrders || 0);
    return {
        totalOrders: Number(summary.totalOrders || 0),
        totalRevenue,
        totalProductsSold: Number(summary.totalProductsSold || 0),
        averageOrderValue: realizedOrders ? totalRevenue / realizedOrders : 0,
        realizedOrders,
        todayRevenue: Number(summary.todayRevenue || 0),
        thisMonthRevenue: Number(summary.thisMonthRevenue || 0),
        pendingOrders: Number(summary.pendingOrders || 0),
        cancelledOrders: Number(summary.cancelledOrders || 0),
        successfulOnlinePayments: Number(summary.successfulOnlinePayments || 0),
        codRevenue: Number(summary.codRevenue || 0),
        onlineRevenue: Number(summary.onlineRevenue || 0),
        refundedOrders: Number(summary.refundedOrders || 0),
        refundedAmount: Number(summary.refundedAmount || 0),
    };
};

const fillDailyBreakdown = (startDate, endDate, rows) => {
    const dataByDate = new Map(rows.map((row) => [row._id, row]));
    const completeRows = [];
    for (let date = startDate; date <= endDate; date = addCalendarDays(date, 1)) {
        completeRows.push(dataByDate.get(date) || {
            _id: date,
            revenue: 0,
            orders: 0,
            realizedOrders: 0,
            productsSold: 0,
            codRevenue: 0,
            onlineRevenue: 0,
        });
    }
    return completeRows;
};

const fillTrendRows = (rows, startKey, endKey, unit) => {
    const dataByKey = new Map(rows.map((row) => [row._id, row]));
    const completeRows = [];
    for (let key = startKey; key <= endKey;) {
        completeRows.push(dataByKey.get(key) || {
            _id: key,
            revenue: 0,
            orders: 0,
            realizedOrders: 0,
            productsSold: 0,
            codRevenue: 0,
            onlineRevenue: 0,
        });
        if (unit === "day") {
            key = addCalendarDays(key, 1);
        } else if (unit === "month") {
            const [year, month] = key.split("-").map(Number);
            const next = new Date(Date.UTC(year, month, 1));
            key = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}`;
        } else {
            key = String(Number(key) + 1);
        }
    }
    return completeRows;
};

const getDashboardSalesData = async (now = new Date()) => {
    const localNow = getDateParts(now);
    const today = formatDateParts(localNow);
    const currentMonthStart = `${localNow.year}-${localNow.month}-01`;
    const todayStart = localDateToUtc(today);
    const currentMonthUtc = localDateToUtc(currentMonthStart);
    const dailyTrendStart = localDateToUtc(addCalendarDays(today, -29));
    const monthlyTrendStartDate = new Date(Date.UTC(Number(localNow.year), Number(localNow.month) - 12, 1));
    const monthlyTrendStartKey = formatDateParts({
        year: String(monthlyTrendStartDate.getUTCFullYear()),
        month: String(monthlyTrendStartDate.getUTCMonth() + 1).padStart(2, "0"),
        day: "01",
    }).slice(0, 7);
    const monthlyTrendEndKey = `${localNow.year}-${localNow.month}`;
    const monthlyTrendStart = localDateToUtc(`${monthlyTrendStartKey}-01`);
    const yearTrendStart = localDateToUtc(`${Number(localNow.year) - 4}-01-01`);
    const orders = (await ConnectDb()).collection("Orders");
    const result = await orders.aggregate([
        ...reportStages(),
        {
            $facet: {
                summary: [summaryGroup()],
                today: [{ $match: { salesReportDate: { $gte: todayStart, $lt: new Date(todayStart.getTime() + DAY_MS) } } }, summaryGroup()],
                thisMonth: [{ $match: { salesReportDate: { $gte: currentMonthUtc, $lt: now } } }, summaryGroup()],
                dailySales: trendFacet(dailyTrendStart, "day", now),
                monthlySales: trendFacet(monthlyTrendStart, "month", now),
                yearlySales: trendFacet(yearTrendStart, "year", now),
                topProducts: productPerformanceFacet(10),
                categorySales: categoryPerformanceFacet(10),
                paymentMethods: [
                    {
                        $group: {
                            _id: { $ifNull: ["$paymentMethod", "unknown"] },
                            orders: { $sum: 1 },
                            revenue: { $sum: { $cond: ["$salesEligible", "$salesNet", 0] } },
                        },
                    },
                    { $sort: { revenue: -1 } },
                ],
            },
        },
    ], { allowDiskUse: true }).toArray();
    const facets = result[0] || {};
    const summary = facets.summary?.[0] || {};
    const todaySummary = facets.today?.[0] || {};
    const monthSummary = facets.thisMonth?.[0] || {};
    return {
        summary: formatSummary({
            ...summary,
            todayRevenue: todaySummary.totalRevenue,
            thisMonthRevenue: monthSummary.totalRevenue,
        }),
        dailySales: fillTrendRows(facets.dailySales || [], addCalendarDays(today, -29), today, "day"),
        monthlySales: fillTrendRows(facets.monthlySales || [], monthlyTrendStartKey, monthlyTrendEndKey, "month"),
        yearlySales: fillTrendRows(facets.yearlySales || [], String(Number(localNow.year) - 4), localNow.year, "year"),
        topProducts: facets.topProducts || [],
        categorySales: facets.categorySales || [],
        paymentMethods: facets.paymentMethods || [],
    };
};

const getReportBundle = async (period, reportType) => {
    const db = await ConnectDb();
    const orders = db.collection("Orders");
    const [facetResult, orderDetails] = await Promise.all([
        orders.aggregate([
            ...reportStages(period),
            {
                $facet: {
                    summary: [summaryGroup()],
                    dailyBreakdown: trendFacet(period.start, "day", period.end),
                    topProducts: productPerformanceFacet(reportType === "monthly" ? 10 : 5),
                    topCategories: categoryPerformanceFacet(10),
                    paymentMethods: [
                        {
                            $group: {
                                _id: { $ifNull: ["$paymentMethod", "unknown"] },
                                orders: { $sum: 1 },
                                revenue: { $sum: { $cond: ["$salesEligible", "$salesNet", 0] } },
                            },
                        },
                    ],
                },
            },
        ], { allowDiskUse: true }).toArray(),
        orders.aggregate([
            ...reportStages(period),
            { $sort: { salesReportDate: 1, _id: 1 } },
            { $limit: MAX_EXCEL_ORDER_ROWS + 1 },
            {
                $project: {
                    orderId: { $toString: "$_id" },
                    customerName: {
                        $let: {
                            vars: {
                                name: {
                                    $trim: {
                                        input: {
                                            $concat: [
                                                { $ifNull: ["$billing.firstName", ""] },
                                                " ",
                                                { $ifNull: ["$billing.lastName", ""] },
                                            ],
                                        },
                                    },
                                },
                            },
                            in: { $cond: [{ $eq: ["$$name", ""] }, "Guest", "$$name"] },
                        },
                    },
                    orderDate: "$salesReportDate",
                    productNames: {
                        $map: {
                            input: { $ifNull: ["$items", []] },
                            as: "item",
                            in: { $ifNull: ["$$item.name", "Product"] },
                        },
                    },
                    quantities: {
                        $map: {
                            input: { $ifNull: ["$items", []] },
                            as: "item",
                            in: { $convert: { input: "$$item.quantity", to: "double", onError: 0, onNull: 0 } },
                        },
                    },
                    unitPrices: {
                        $map: {
                            input: { $ifNull: ["$items", []] },
                            as: "item",
                            in: { $convert: { input: "$$item.price", to: "double", onError: 0, onNull: 0 } },
                        },
                    },
                    total: "$salesTotal",
                    paymentMethod: { $ifNull: ["$paymentMethod", "unknown"] },
                    paymentStatus: { $ifNull: ["$paymentStatus", "unknown"] },
                    orderStatus: { $ifNull: ["$orderStatus", "unknown"] },
                },
            },
        ], { allowDiskUse: true }).toArray(),
    ]);
    if (orderDetails.length > MAX_EXCEL_ORDER_ROWS) {
        const error = new Error(`This report contains more than ${MAX_EXCEL_ORDER_ROWS.toLocaleString("en-IN")} orders. Choose a shorter date range.`);
        error.statusCode = 413;
        throw error;
    }
    const facets = facetResult[0] || {};
    return {
        summary: formatSummary(facets.summary?.[0]),
        dailyBreakdown: fillDailyBreakdown(period.startDate, period.endDate, facets.dailyBreakdown || []),
        topProducts: facets.topProducts || [],
        topCategories: facets.topCategories || [],
        paymentMethods: facets.paymentMethods || [],
        orders: orderDetails,
    };
};

module.exports = {
    TIME_ZONE,
    MAX_CUSTOM_RANGE_DAYS,
    getDateParts,
    formatDateParts,
    isValidDateString,
    localDateToUtc,
    addCalendarDays,
    getDailyPeriod,
    getMonthlyPeriod,
    getPreviousDailyPeriod,
    getPreviousMonthlyPeriod,
    getCustomPeriod,
    objectIdDateRange,
    reportStages,
    summaryGroup,
    trendFacet,
    productPerformanceFacet,
    categoryPerformanceFacet,
    fillDailyBreakdown,
    fillTrendRows,
    getDashboardSalesData,
    getReportBundle,
};
