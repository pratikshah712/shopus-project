const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");
const { ACCOUNT_ROLES, getAccountAccessError, hasSellerAccess, normalizeRole } = require("../middleware/accountAccess");
const {
    TIME_ZONE,
    addCalendarDays,
    categoryPerformanceFacet,
    fillTrendRows,
    formatDateParts,
    getCustomPeriod,
    getDateParts,
    getDailyPeriod,
    getMonthlyPeriod,
    getPreviousDailyPeriod,
    getPreviousMonthlyPeriod,
    localDateToUtc,
    productPerformanceFacet,
    reportStages,
    summaryGroup,
    trendFacet,
} = require("./salesReportService");
const {
    getAccountActivity,
    getUnreadCount,
} = require("./notificationService");

const INVENTORY_LOW_LIMIT = 5;
const DASHBOARD_LIST_LIMIT = 10;

const toNumber = (field) => ({
    $convert: { input: field, to: "double", onError: 0, onNull: 0 },
});

const parseAnalyticsPeriod = (query = {}, now = new Date()) => {
    const allowedKeys = ["period", "startDate", "endDate"];
    if (Object.keys(query).some((key) => !allowedKeys.includes(key))) {
        throw new Error("Unsupported analytics date filter");
    }

    const periodKey = query.period || "last30";
    if (periodKey !== "custom" && (query.startDate !== undefined || query.endDate !== undefined)) {
        throw new Error("Start and end dates are only accepted for a custom period");
    }
    const today = formatDateParts(getDateParts(now));
    if (periodKey === "today") return { ...getDailyPeriod(today), key: periodKey };
    if (periodKey === "yesterday") return { ...getPreviousDailyPeriod(now), key: periodKey };
    if (periodKey === "last7") {
        return { ...getCustomPeriod(addCalendarDays(today, -6), today), key: periodKey };
    }
    if (periodKey === "last30") {
        return { ...getCustomPeriod(addCalendarDays(today, -29), today), key: periodKey };
    }
    if (periodKey === "this_month") {
        return { ...getMonthlyPeriod(today.slice(0, 7)), key: periodKey };
    }
    if (periodKey === "previous_month") {
        return { ...getPreviousMonthlyPeriod(now), key: periodKey };
    }
    if (periodKey === "custom") {
        return { ...getCustomPeriod(query.startDate, query.endDate), key: periodKey };
    }
    throw new Error("Select today, yesterday, last7, last30, this_month, previous_month, or custom");
};

const getPreviousPeriod = (period) => {
    const duration = period.end.getTime() - period.start.getTime();
    const start = new Date(period.start.getTime() - duration);
    const end = period.start;
    return {
        start,
        end,
        startDate: formatDateParts(getDateParts(start)),
        endDate: formatDateParts(getDateParts(new Date(end.getTime() - 1))),
    };
};

const formatSummary = (summary = {}, statuses = []) => {
    const byStatus = Object.fromEntries(statuses.map((item) => [item._id || "unknown", item.count]));
    const totalRevenue = Number(summary.totalRevenue || 0);
    const realizedOrders = Number(summary.realizedOrders || 0);
    return {
        totalOrders: Number(summary.totalOrders || 0),
        totalRevenue,
        realizedOrders,
        totalProductsSold: Number(summary.totalProductsSold || 0),
        averageOrderValue: realizedOrders ? totalRevenue / realizedOrders : 0,
        pendingOrders: Number(summary.pendingOrders || 0),
        deliveredOrders: Number(byStatus.delivered || 0),
        cancelledOrders: Number(summary.cancelledOrders || 0),
        successfulOnlinePayments: Number(summary.successfulOnlinePayments || 0),
        codRevenue: Number(summary.codRevenue || 0),
        onlineRevenue: Number(summary.onlineRevenue || 0),
        refundedOrders: Number(summary.refundedOrders || 0),
        refundedAmount: Number(summary.refundedAmount || 0),
        statuses: byStatus,
    };
};

const statusFacet = () => [{
    $group: {
        _id: { $ifNull: ["$orderStatus", "unknown"] },
        count: { $sum: 1 },
    },
}];

const statusCountMap = (rows = []) => Object.fromEntries(rows.map((item) => [item._id || "unknown", item.count]));

const revenueGrowthPercent = (current, previous) => (
    previous > 0 ? ((current - previous) / previous) * 100 : null
);

const dateLabel = (period) => ({
    startDate: period.startDate,
    endDate: period.endDate,
    timezone: TIME_ZONE,
});

const recentOrderProjection = {
    orderId: { $toString: "$_id" },
    orderStatus: { $ifNull: ["$orderStatus", "unknown"] },
    paymentStatus: { $ifNull: ["$paymentStatus", "unknown"] },
    paymentMethod: { $ifNull: ["$paymentMethod", "unknown"] },
    total: "$salesTotal",
    orderDate: "$salesReportDate",
    items: {
        $map: {
            input: { $ifNull: ["$items", []] },
            as: "item",
            in: {
                name: { $ifNull: ["$$item.name", "Product"] },
                quantity: toNumber("$$item.quantity"),
            },
        },
    },
};

const sellerSalesStages = (sellerId) => [
    { $unwind: "$items" },
    {
        $lookup: {
            from: "Products",
            let: { productId: "$items.productId", sellerId },
            pipeline: [
                {
                    $match: {
                        $expr: {
                            $and: [
                                { $eq: ["$_id", "$$productId"] },
                                {
                                    $or: [
                                        { $eq: ["$sellerId", "$$sellerId"] },
                                        { $eq: ["$ownerId", "$$sellerId"] },
                                    ],
                                },
                            ],
                        },
                    },
                },
                { $project: { _id: 1, name: 1, price: 1, qty: 1, category_id: 1 } },
            ],
            as: "sellerProduct",
        },
    },
    { $unwind: "$sellerProduct" },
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
];

const sellerOrderGrouping = () => [
    {
        $group: {
            _id: "$_id",
            salesReportDate: { $first: "$salesReportDate" },
            orderStatus: { $first: "$orderStatus" },
            paymentStatus: { $first: "$paymentStatus" },
            paymentMethod: { $first: "$paymentMethod" },
            salesTotal: { $first: "$salesTotal" },
            salesNet: { $first: "$salesNet" },
            salesEligible: { $first: "$salesEligible" },
            revenue: {
                $sum: {
                    $cond: [
                        "$salesEligible",
                        {
                            $multiply: [
                                "$salesLineGross",
                                { $cond: [{ $gt: ["$salesTotal", 0] }, { $divide: ["$salesNet", "$salesTotal"] }, 0] },
                            ],
                        },
                        0,
                    ],
                },
            },
            unitsSold: {
                $sum: {
                    $cond: [
                        { $and: ["$salesEligible", { $gt: ["$salesNet", 0] }] },
                        "$salesLineQuantity",
                        0,
                    ],
                },
            },
            products: {
                $push: {
                    name: { $ifNull: ["$sellerProduct.name", "$items.name"] },
                    quantity: "$salesLineQuantity",
                },
            },
        },
    },
];

const sellerSummaryFacet = () => [
    {
        $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            totalRevenue: { $sum: "$revenue" },
            realizedOrders: { $sum: { $cond: [{ $gt: ["$revenue", 0] }, 1, 0] } },
            productsSold: { $sum: "$unitsSold" },
            pendingOrders: {
                $sum: { $cond: [{ $in: ["$orderStatus", ["placed", "processing", "shipped"]] }, 1, 0] },
            },
            deliveredOrders: { $sum: { $cond: [{ $eq: ["$orderStatus", "delivered"] }, 1, 0] } },
            cancelledOrders: { $sum: { $cond: [{ $eq: ["$orderStatus", "cancelled"] }, 1, 0] } },
        },
    },
];

const sellerDashboardOrderData = async (orders, sellerId, period) => {
    const [result] = await orders.aggregate([
        ...reportStages(period),
        ...sellerSalesStages(sellerId),
        ...sellerOrderGrouping(),
        {
            $facet: {
                summary: sellerSummaryFacet(),
                salesTrend: [
                    {
                        $group: {
                            _id: {
                                $dateToString: {
                                    format: "%Y-%m-%d",
                                    date: "$salesReportDate",
                                    timezone: TIME_ZONE,
                                },
                            },
                            revenue: { $sum: "$revenue" },
                            orders: { $sum: 1 },
                        },
                    },
                    { $sort: { _id: 1 } },
                ],
                recentOrders: [
                    { $sort: { salesReportDate: -1, _id: -1 } },
                    { $limit: DASHBOARD_LIST_LIMIT },
                    {
                        $project: {
                            _id: 0,
                            orderId: { $toString: "$_id" },
                            orderStatus: 1,
                            paymentStatus: 1,
                            paymentMethod: 1,
                            orderDate: "$salesReportDate",
                            revenue: 1,
                            items: "$products",
                        },
                    },
                ],
            },
        },
    ], { allowDiskUse: true }).toArray();
    return result || {};
};

const sellerProductStats = async (db, sellerId) => {
    const [result] = await db.collection("Products").aggregate([
        {
            $match: {
                $or: [
                    { sellerId },
                    { ownerId: sellerId },
                ],
            },
        },
        {
            $addFields: {
                numericQty: toNumber("$qty"),
            },
        },
        {
            $facet: {
                summary: [
                    {
                        $group: {
                            _id: null,
                            totalProducts: { $sum: 1 },
                            outOfStock: { $sum: { $cond: [{ $lte: ["$numericQty", 0] }, 1, 0] } },
                            lowStock: {
                                $sum: {
                                    $cond: [
                                        { $and: [{ $gt: ["$numericQty", 0] }, { $lte: ["$numericQty", INVENTORY_LOW_LIMIT] }] },
                                        1,
                                        0,
                                    ],
                                },
                            },
                            healthyStock: { $sum: { $cond: [{ $gt: ["$numericQty", INVENTORY_LOW_LIMIT] }, 1, 0] } },
                        },
                    },
                ],
                lowStockProducts: [
                    { $match: { numericQty: { $lte: INVENTORY_LOW_LIMIT } } },
                    { $sort: { numericQty: 1, _id: -1 } },
                    { $limit: DASHBOARD_LIST_LIMIT },
                    { $project: { name: 1, qty: "$numericQty", price: 1, imgurl: 1 } },
                ],
            },
        },
    ]).toArray();
    return result || {};
};

const sellerProductPerformance = async (orders, sellerId, period) => orders.aggregate([
    ...reportStages(period),
    ...sellerSalesStages(sellerId),
    {
        $match: {
            salesEligible: true,
            salesNet: { $gt: 0 },
        },
    },
    {
        $group: {
            _id: { productId: "$sellerProduct._id", orderId: "$_id" },
            name: { $first: { $ifNull: ["$sellerProduct.name", "$items.name"] } },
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
    { $limit: DASHBOARD_LIST_LIMIT },
    {
        $project: {
            _id: 0,
            productId: { $toString: "$_id" },
            name: 1,
            quantitySold: 1,
            salesAmount: 1,
            orderCount: 1,
        },
    },
], { allowDiskUse: true }).toArray();

const getSellerDashboard = async (db, account, period) => {
    const sellerId = new ObjectId(account.id);
    const orders = db.collection("Orders");
    const previousPeriod = getPreviousPeriod(period);
    const [
        current,
        previous,
        productStats,
        productPerformance,
    ] = await Promise.all([
        sellerDashboardOrderData(orders, sellerId, period),
        sellerDashboardOrderData(orders, sellerId, previousPeriod),
        sellerProductStats(db, sellerId),
        sellerProductPerformance(orders, sellerId, period),
    ]);

    const summary = current.summary?.[0] || {};
    const currentRevenue = Number(summary.totalRevenue || 0);
    const previousRevenue = Number(previous.summary?.[0]?.totalRevenue || 0);
    const trend = fillTrendRows(current.salesTrend || [], period.startDate, period.endDate, "day");
    const stats = productStats.summary?.[0] || {};
    return {
        role: "seller",
        period: dateLabel(period),
        summary: {
            totalProducts: Number(stats.totalProducts || 0),
            totalOrders: Number(summary.totalOrders || 0),
            totalRevenue: currentRevenue,
            revenueGrowthPercent: revenueGrowthPercent(currentRevenue, previousRevenue),
            unitsSold: Number(summary.productsSold || 0),
            pendingOrders: Number(summary.pendingOrders || 0),
            deliveredOrders: Number(summary.deliveredOrders || 0),
            cancelledOrders: Number(summary.cancelledOrders || 0),
            outOfStockProducts: Number(stats.outOfStock || 0),
            lowStockProducts: Number(stats.lowStock || 0),
            healthyStockProducts: Number(stats.healthyStock || 0),
        },
        salesTrend: trend,
        productPerformance,
        inventory: {
            outOfStock: Number(stats.outOfStock || 0),
            lowStock: Number(stats.lowStock || 0),
            healthy: Number(stats.healthyStock || 0),
            threshold: INVENTORY_LOW_LIMIT,
        },
        lowStockProducts: productStats.lowStockProducts || [],
        recentOrders: current.recentOrders || [],
    };
};

const adminTopSellers = async (orders, period) => orders.aggregate([
    ...reportStages(period),
    { $unwind: "$items" },
    {
        $lookup: {
            from: "Products",
            let: { productId: "$items.productId" },
            pipeline: [
                { $match: { $expr: { $eq: ["$_id", "$$productId"] } } },
                { $project: { sellerId: 1, ownerId: 1 } },
            ],
            as: "salesProduct",
        },
    },
    { $unwind: "$salesProduct" },
    {
        $addFields: {
            reportSellerId: { $ifNull: ["$salesProduct.sellerId", "$salesProduct.ownerId"] },
            salesLineGross: {
                $ifNull: [
                    { $convert: { input: "$items.total", to: "double", onError: null, onNull: null } },
                    { $multiply: [toNumber("$items.price"), toNumber("$items.quantity")] },
                ],
            },
            salesLineQuantity: toNumber("$items.quantity"),
        },
    },
    {
        $match: {
            reportSellerId: { $ne: null },
            salesEligible: true,
            salesNet: { $gt: 0 },
        },
    },
    {
        $group: {
            _id: { sellerId: "$reportSellerId", orderId: "$_id" },
            gross: { $sum: "$salesLineGross" },
            unitsSold: { $sum: "$salesLineQuantity" },
            orderTotal: { $first: "$salesTotal" },
            netTotal: { $first: "$salesNet" },
        },
    },
    {
        $group: {
            _id: "$_id.sellerId",
            revenue: {
                $sum: {
                    $multiply: [
                        "$gross",
                        { $cond: [{ $gt: ["$orderTotal", 0] }, { $divide: ["$netTotal", "$orderTotal"] }, 0] },
                    ],
                },
            },
            unitsSold: { $sum: "$unitsSold" },
            orderCount: { $sum: 1 },
        },
    },
    { $sort: { revenue: -1 } },
    { $limit: DASHBOARD_LIST_LIMIT },
    {
        $lookup: {
            from: "users",
            let: { sellerId: "$_id" },
            pipeline: [
                { $match: { $expr: { $eq: ["$_id", "$$sellerId"] } } },
                { $project: { username: 1 } },
            ],
            as: "seller",
        },
    },
    {
        $project: {
            _id: 0,
            sellerId: { $toString: "$_id" },
            name: { $ifNull: [{ $arrayElemAt: ["$seller.username", 0] }, "Seller"] },
            revenue: 1,
            unitsSold: 1,
            orderCount: 1,
        },
    },
], { allowDiskUse: true }).toArray();

const getAdminDashboard = async (db, account, period) => {
    const orders = db.collection("Orders");
    const previousPeriod = getPreviousPeriod(period);
    const productStatsPromise = db.collection("Products").aggregate([
        { $addFields: { numericQty: toNumber("$qty") } },
        {
            $facet: {
                summary: [
                    {
                        $group: {
                            _id: null,
                            totalProducts: { $sum: 1 },
                            outOfStock: { $sum: { $cond: [{ $lte: ["$numericQty", 0] }, 1, 0] } },
                            lowStock: {
                                $sum: {
                                    $cond: [
                                        { $and: [{ $gt: ["$numericQty", 0] }, { $lte: ["$numericQty", INVENTORY_LOW_LIMIT] }] },
                                        1,
                                        0,
                                    ],
                                },
                            },
                        },
                    },
                ],
                lowStockProducts: [
                    { $match: { numericQty: { $lte: INVENTORY_LOW_LIMIT } } },
                    { $sort: { numericQty: 1, _id: -1 } },
                    { $limit: DASHBOARD_LIST_LIMIT },
                    { $project: { name: 1, qty: "$numericQty", price: 1, imgurl: 1 } },
                ],
            },
        },
    ]).toArray();
    const [currentFacet, previousFacet, topSellers, productStatsResult, totalUsers, totalSellers, activityResult, unreadCount] = await Promise.all([
        orders.aggregate([
            ...reportStages(period),
            {
                $facet: {
                    summary: [summaryGroup()],
                    statuses: statusFacet(),
                    salesTrend: trendFacet(period.start, "day", period.end),
                    topProducts: productPerformanceFacet(DASHBOARD_LIST_LIMIT),
                    categorySales: categoryPerformanceFacet(DASHBOARD_LIST_LIMIT),
                },
            },
        ], { allowDiskUse: true }).toArray(),
        orders.aggregate([...reportStages(previousPeriod), summaryGroup()], { allowDiskUse: true }).toArray(),
        adminTopSellers(orders, period),
        productStatsPromise,
        db.collection("users").countDocuments({ role: "User" }),
        db.collection("users").countDocuments({ role: "Seller" }),
        getAccountActivity(db, account.id, { page: 1, limit: DASHBOARD_LIST_LIMIT }),
        getUnreadCount(db, account.id),
    ]);
    const facets = currentFacet[0] || {};
    const summary = formatSummary(facets.summary?.[0], facets.statuses);
    const previousRevenue = Number(previousFacet[0]?.totalRevenue || 0);
    const productStats = productStatsResult[0] || {};
    const inventory = productStats.summary?.[0] || {};
    return {
        role: "admin",
        period: dateLabel(period),
        summary: {
            ...summary,
            totalUsers,
            totalSellers,
            totalProducts: Number(inventory.totalProducts || 0),
            revenueGrowthPercent: revenueGrowthPercent(summary.totalRevenue, previousRevenue),
            outOfStockProducts: Number(inventory.outOfStock || 0),
            lowStockProducts: Number(inventory.lowStock || 0),
        },
        salesTrend: fillTrendRows(facets.salesTrend || [], period.startDate, period.endDate, "day"),
        topProducts: facets.topProducts || [],
        topSellers,
        categorySales: facets.categorySales || [],
        lowStockProducts: productStats.lowStockProducts || [],
        recentActivities: activityResult.activities || [],
        unreadCount,
    };
};

const userSpendingTrend = async (orders, userId, now) => {
    const localNow = getDateParts(now);
    const firstMonth = new Date(Date.UTC(Number(localNow.year), Number(localNow.month) - 6, 1));
    const startDate = `${firstMonth.getUTCFullYear()}-${String(firstMonth.getUTCMonth() + 1).padStart(2, "0")}-01`;
    const endDate = formatDateParts(getDateParts(new Date(localDateToUtc(formatDateParts(localNow)).getTime() + 24 * 60 * 60 * 1000)));
    const period = {
        start: localDateToUtc(startDate),
        end: localDateToUtc(endDate),
        startDate,
        endDate: addCalendarDays(endDate, -1),
    };
    const rows = await orders.aggregate([
        ...reportStages(period),
        { $match: { userId } },
        {
            $group: {
                _id: {
                    $dateToString: {
                        format: "%Y-%m",
                        date: "$salesReportDate",
                        timezone: TIME_ZONE,
                    },
                },
                revenue: { $sum: { $cond: ["$salesEligible", "$salesNet", 0] } },
                orders: { $sum: 1 },
            },
        },
        { $sort: { _id: 1 } },
    ], { allowDiskUse: true }).toArray();
    return fillTrendRows(
        rows,
        startDate.slice(0, 7),
        formatDateParts(localNow).slice(0, 7),
        "month",
    );
};

const userCategoryHistory = async (orders, userId) => orders.aggregate([
    ...reportStages(),
    { $match: { userId, salesEligible: true, salesNet: { $gt: 0 } } },
    { $unwind: "$items" },
    {
        $lookup: {
            from: "Products",
            let: { productId: "$items.productId" },
            pipeline: [
                { $match: { $expr: { $eq: ["$_id", "$$productId"] } } },
                { $project: { category_id: 1 } },
            ],
            as: "purchasedProduct",
        },
    },
    { $unwind: "$purchasedProduct" },
    {
        $group: {
            _id: "$purchasedProduct.category_id",
            quantity: { $sum: toNumber("$items.quantity") },
        },
    },
    { $sort: { quantity: -1 } },
    { $limit: 5 },
    {
        $lookup: {
            from: "Cateogry",
            let: { categoryId: "$_id" },
            pipeline: [
                { $match: { $expr: { $eq: [{ $toString: "$_id" }, { $toString: "$$categoryId" }] } } },
                { $project: { CateogryName: 1 } },
            ],
            as: "category",
        },
    },
    {
        $project: {
            _id: 0,
            categoryId: "$_id",
            name: { $ifNull: [{ $arrayElemAt: ["$category.CateogryName", 0] }, "Uncategorized"] },
            quantity: 1,
        },
    },
], { allowDiskUse: true }).toArray();

const getUserDashboard = async (db, account, period, now = new Date()) => {
    const userId = new ObjectId(account.id);
    const orders = db.collection("Orders");
    const [
        currentFacet,
        spendingTrend,
        categories,
        wishlist,
        purchasedProductRows,
        activityResult,
        unreadCount,
    ] = await Promise.all([
        orders.aggregate([
            ...reportStages(period),
            { $match: { userId } },
            {
                $facet: {
                    summary: [summaryGroup()],
                    statuses: statusFacet(),
                    dailyTrend: trendFacet(period.start, "day", period.end),
                    recentOrders: [
                        { $sort: { salesReportDate: -1, _id: -1 } },
                        { $limit: DASHBOARD_LIST_LIMIT },
                        { $project: recentOrderProjection },
                    ],
                },
            },
        ], { allowDiskUse: true }).toArray(),
        userSpendingTrend(orders, userId, now),
        userCategoryHistory(orders, userId),
        db.collection("wishlist").findOne({ userId }, { projection: { wishlist_items: 1 } }),
        orders.aggregate([
            { $match: { userId } },
            { $unwind: "$items" },
            { $group: { _id: "$items.productId" } },
        ], { allowDiskUse: true }).toArray(),
        getAccountActivity(db, userId, { page: 1, limit: DASHBOARD_LIST_LIMIT }),
        getUnreadCount(db, userId),
    ]);
    const facets = currentFacet[0] || {};
    const summary = formatSummary(facets.summary?.[0], facets.statuses);
    const purchasedProductIds = purchasedProductRows.map(({ _id }) => _id).filter(Boolean);
    const recommendationCategoryIds = categories.map((item) => item.categoryId).filter(Boolean);
    const recommendations = recommendationCategoryIds.length
        ? await db.collection("Products").find({
            category_id: { $in: recommendationCategoryIds },
            _id: { $nin: purchasedProductIds },
            qty: { $gt: 0 },
        }, {
            projection: { name: 1, price: 1, imgurl: 1, category_id: 1, qty: 1, isAvailable: 1 },
        }).sort({ rating: -1, _id: -1 }).limit(DASHBOARD_LIST_LIMIT * 2).toArray()
        : [];
    const filteredRecommendations = recommendations
        .filter((product) => ![false, 0, "false", "0"].includes(product.isAvailable))
        .slice(0, DASHBOARD_LIST_LIMIT)
        .map((product) => ({
            productId: String(product._id),
            name: product.name || "Product",
            price: Number(product.price) || 0,
            imgurl: product.imgurl || "",
            category: product.category_id || "",
        }));
    const currentMonthKey = formatDateParts(getDateParts(now)).slice(0, 7);
    const currentMonthOrders = spendingTrend.find((row) => row._id === currentMonthKey)?.orders || 0;
    const latestOrder = facets.recentOrders?.[0];
    const insights = [
        `You placed ${currentMonthOrders} order${currentMonthOrders === 1 ? "" : "s"} this month.`,
        ...(categories.length ? [`Your most purchased category is ${categories[0].name}.`] : []),
        ...(latestOrder ? [`Your latest order is currently ${latestOrder.orderStatus}.`] : []),
    ];

    return {
        role: "user",
        period: dateLabel(period),
        summary: {
            totalOrders: summary.totalOrders,
            totalSpent: summary.totalRevenue,
            pendingOrders: summary.pendingOrders,
            deliveredOrders: summary.deliveredOrders,
            cancelledOrders: summary.cancelledOrders,
            wishlistCount: Array.isArray(wishlist?.wishlist_items) ? wishlist.wishlist_items.length : 0,
        },
        dailyTrend: fillTrendRows(facets.dailyTrend || [], period.startDate, period.endDate, "day"),
        monthlySpending: spendingTrend,
        orderStatuses: summary.statuses,
        frequentCategories: categories,
        recommendations: filteredRecommendations,
        recentPurchases: facets.recentOrders || [],
        latestOrder: latestOrder || null,
        insights,
        recentActivities: activityResult.activities || [],
        unreadCount,
    };
};

const getAuthorizedDashboardAccount = async (db, account) => {
    const accountId = account?.id || account?._id;
    if (!accountId || !ObjectId.isValid(String(accountId))) {
        const error = new Error("Dashboard data is not available for this account.");
        error.statusCode = 401;
        throw error;
    }

    const currentAccount = await db.collection("users").findOne(
        { _id: new ObjectId(String(accountId)) },
        {
            projection: {
                role: 1,
                sellerApplication: 1,
                deletedAt: 1,
                deleted: 1,
                active: 1,
                suspended: 1,
            },
        },
    );
    const accountAccessError = getAccountAccessError(currentAccount);
    if (accountAccessError) {
        const error = new Error(accountAccessError.message);
        error.statusCode = accountAccessError.statusCode;
        throw error;
    }

    const role = normalizeRole(currentAccount.role);
    if (!ACCOUNT_ROLES.has(role) || role !== normalizeRole(account.role)) {
        const error = new Error("Dashboard data is not available for this account.");
        error.statusCode = 403;
        throw error;
    }
    if (role === "seller" && !hasSellerAccess(currentAccount)) {
        const error = new Error("Seller access is not approved.");
        error.statusCode = 403;
        throw error;
    }
    return { ...account, id: String(accountId), role };
};

const getDashboardData = async (account, period) => {
    const db = await ConnectDb();
    const authorizedAccount = await getAuthorizedDashboardAccount(db, account);
    if (authorizedAccount.role === "admin") return getAdminDashboard(db, authorizedAccount, period);
    if (authorizedAccount.role === "seller") return getSellerDashboard(db, authorizedAccount, period);
    if (authorizedAccount.role === "user") return getUserDashboard(db, authorizedAccount, period);
    const error = new Error("Dashboard data is not available for this account.");
    error.statusCode = 403;
    throw error;
};

const getIntelligenceContext = async (account, period) => {
    const dashboard = await getDashboardData(account, period);
    if (account.role === "admin") {
        return {
            period: dashboard.period,
            summary: dashboard.summary,
            salesTrend: dashboard.salesTrend,
            topProducts: dashboard.topProducts,
            topSellers: dashboard.topSellers,
            categorySales: dashboard.categorySales,
            lowStockProducts: dashboard.lowStockProducts,
        };
    }
    if (account.role === "seller") {
        return {
            period: dashboard.period,
            summary: dashboard.summary,
            salesTrend: dashboard.salesTrend,
            productPerformance: dashboard.productPerformance,
            inventory: dashboard.inventory,
            lowStockProducts: dashboard.lowStockProducts,
        };
    }
    return {
        period: dashboard.period,
        summary: dashboard.summary,
        monthlySpending: dashboard.monthlySpending,
        orderStatuses: dashboard.orderStatuses,
        frequentCategories: dashboard.frequentCategories,
        latestOrder: dashboard.latestOrder
            ? {
                orderStatus: dashboard.latestOrder.orderStatus,
                paymentStatus: dashboard.latestOrder.paymentStatus,
                orderDate: dashboard.latestOrder.orderDate,
                total: dashboard.latestOrder.total,
            }
            : null,
        insights: dashboard.insights,
    };
};

module.exports = {
    INVENTORY_LOW_LIMIT,
    parseAnalyticsPeriod,
    getAuthorizedDashboardAccount,
    getPreviousPeriod,
    formatSummary,
    getDashboardData,
    getIntelligenceContext,
    sellerSalesStages,
    adminTopSellers,
    userCategoryHistory,
};
