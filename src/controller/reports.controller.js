const { ConnectDb } = require("../config/connectDb");

const GetAdminReports = async (_req, res) => {
    try {
        const db = await ConnectDb();
        const [orderStats, productCount, userCount, lowStock, lowStockCount, monthlySales, recentOrders] = await Promise.all([
            db.collection("Orders").aggregate([
                {
                    $group: {
                        _id: null,
                        totalOrders: { $sum: 1 },
                        revenue: {
                            $sum: {
                                $cond: [
                                    {
                                        $or: [
                                            {
                                                $in: ["$paymentStatus", ["paid", "partially_refunded"]],
                                            },
                                            {
                                                $and: [
                                                    { $eq: ["$paymentMethod", "cod"] },
                                                    { $eq: ["$orderStatus", "delivered"] },
                                                ],
                                            },
                                        ],
                                    },
                                    {
                                        $subtract: [
                                            { $ifNull: ["$total", 0] },
                                            { $ifNull: ["$refund.amount", 0] },
                                        ],
                                    },
                                    0,
                                ],
                            },
                        },
                        paidOrders: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, 1, 0] } },
                        pendingOrders: { $sum: { $cond: [{ $eq: ["$paymentStatus", "pending"] }, 1, 0] } },
                        refundedOrders: { $sum: { $cond: [{ $in: ["$paymentStatus", ["refunded", "partially_refunded"]] }, 1, 0] } },
                    },
                },
            ]).toArray(),
            db.collection("Products").countDocuments(),
            db.collection("users").countDocuments({ role: "User" }),
            db.collection("Products").find(
                { qty: { $lte: 5 } },
                { projection: { name: 1, qty: 1, price: 1 } }
            ).sort({ qty: 1 }).limit(20).toArray(),
            db.collection("Products").countDocuments({ qty: { $lte: 5 } }),
            db.collection("Orders").aggregate([
                { $match: { paymentStatus: { $in: ["paid", "partially_refunded"] } } },
                {
                    $addFields: {
                        reportDate: { $ifNull: ["$createdAt", { $toDate: "$_id" }] },
                    },
                },
                { $match: { reportDate: { $gte: new Date(new Date().getFullYear(), new Date().getMonth() - 5, 1) } } },
                {
                    $group: {
                        _id: { year: { $year: "$reportDate" }, month: { $month: "$reportDate" } },
                        revenue: { $sum: { $subtract: ["$total", { $ifNull: ["$refund.amount", 0] }] } },
                        orders: { $sum: 1 },
                    },
                },
                { $sort: { "_id.year": 1, "_id.month": 1 } },
            ]).toArray(),
            db.collection("Orders").find({}, { projection: { items: 1, total: 1, paymentStatus: 1, orderStatus: 1, billing: 1, createdAt: 1, add_At: 1 } })
                .sort({ _id: -1 }).limit(10).toArray(),
        ]);
        return res.status(200).send({
            success: true,
            data: {
                ...((orderStats[0]) || { totalOrders: 0, revenue: 0, paidOrders: 0, pendingOrders: 0, refundedOrders: 0 }),
                totalProducts: productCount,
                totalUsers: userCount,
                lowStock,
                lowStockCount,
                monthlySales,
                recentOrders,
            },
        });
    } catch (error) {
        console.error("Failed to build admin reports:", error.message);
        return res.status(500).send({ success: false, message: "Unable to load admin reports" });
    }
};

module.exports = { GetAdminReports };
