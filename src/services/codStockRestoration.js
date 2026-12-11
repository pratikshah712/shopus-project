const { ObjectId } = require("mongodb");
const { randomUUID } = require("node:crypto");

const LEASE_MS = 2 * 60 * 1000;
const RECOVERY_INTERVAL_MS = 30 * 1000;
const RECOVERY_BATCH_SIZE = 25;

const groupOrderItemsByProduct = (items = []) => {
    const quantities = new Map();
    for (const item of items) {
        const productId = String(item.productId || "");
        const quantity = Number(item.quantity);
        if (!ObjectId.isValid(productId) || !Number.isSafeInteger(quantity) || quantity < 1) {
            throw new Error("Order contains an invalid stock reservation");
        }
        const total = (quantities.get(productId) || 0) + quantity;
        if (!Number.isSafeInteger(total)) {
            throw new Error("Order stock reservation exceeds the supported quantity");
        }
        quantities.set(productId, total);
    }
    return [...quantities.entries()].map(([productId, quantity]) => ({ productId, quantity }));
};

const setRestorationFailure = async (orders, orderId, leaseOwner, error) => {
    const result = await orders.updateOne(
        { _id: orderId, stockRestorationLeaseOwner: leaseOwner },
        {
            $set: {
                stockRestorationPending: true,
                stockRestorationLastError: String(error.message || "Stock restoration failed").slice(0, 300),
                stockRestorationFailedAt: new Date(),
            },
            $unset: {
                stockRestorationLeaseOwner: "",
                stockRestorationLeaseUntil: "",
            },
        },
    );
    if (!result.matchedCount) {
        throw new Error("Stock restoration lease was lost before failure could be recorded");
    }
};

const restoreCancelledCODStock = async (db, orderId, { leaseOwner = randomUUID() } = {}) => {
    if (!ObjectId.isValid(String(orderId || ""))) {
        throw new Error("A valid order ID is required for stock restoration");
    }

    const orders = db.collection("Orders");
    const now = new Date();
    const claimed = await orders.findOneAndUpdate(
        {
            _id: new ObjectId(String(orderId)),
            paymentMethod: "cod",
            orderStatus: "cancelled",
            stockRestored: { $ne: true },
            stockRestorationPending: true,
            $or: [
                { stockRestorationLeaseUntil: { $exists: false } },
                { stockRestorationLeaseUntil: { $lte: now } },
            ],
        },
        {
            $set: {
                stockRestorationLeaseOwner: leaseOwner,
                stockRestorationLeaseUntil: new Date(now.getTime() + LEASE_MS),
            },
            $inc: { stockRestorationAttempts: 1 },
        },
        { returnDocument: "after" },
    );

    if (!claimed) {
        const current = await orders.findOne(
            { _id: new ObjectId(String(orderId)) },
            { projection: { stockRestored: 1, stockRestorationPending: 1 } },
        );
        return {
            claimed: false,
            restored: current?.stockRestored === true,
            pending: current?.stockRestorationPending === true,
        };
    }

    if (claimed.stockReserved === false) {
        const completed = await orders.updateOne(
            { _id: claimed._id, stockRestorationLeaseOwner: leaseOwner },
            {
                $set: { stockRestored: true, stockRestorationPending: false, stockRestoredAt: new Date() },
                $unset: { stockRestorationLeaseOwner: "", stockRestorationLeaseUntil: "" },
            },
        );
        if (!completed.matchedCount) {
            throw new Error("Stock restoration lease was lost before completion could be recorded");
        }
        return { claimed: true, restored: true, pending: false };
    }

    let reservations;
    try {
        reservations = groupOrderItemsByProduct(claimed.items);
    } catch (error) {
        await setRestorationFailure(orders, claimed._id, leaseOwner, error);
        return { claimed: true, restored: false, pending: true };
    }

    try {
        for (const { productId, quantity } of reservations) {
            const productObjectId = new ObjectId(productId);
            const update = await db.collection("Products").updateOne(
                {
                    _id: productObjectId,
                    codRestorationOrderIds: { $ne: String(claimed._id) },
                },
                {
                    $inc: { qty: quantity },
                    $addToSet: { codRestorationOrderIds: String(claimed._id) },
                },
            );

            if (update.matchedCount) continue;

            const product = await db.collection("Products").findOne(
                { _id: productObjectId },
                { projection: { codRestorationOrderIds: 1 } },
            );
            if (!product) {
                throw new Error(`Reserved product ${productId} no longer exists`);
            }
            if (!(product.codRestorationOrderIds || []).includes(String(claimed._id))) {
                throw new Error(`Stock restoration for product ${productId} was not applied`);
            }
        }

        const completed = await orders.updateOne(
            { _id: claimed._id, stockRestorationLeaseOwner: leaseOwner },
            {
                $set: {
                    stockRestored: true,
                    stockRestorationPending: false,
                    stockRestoredAt: new Date(),
                },
                $unset: {
                    stockRestorationLeaseOwner: "",
                    stockRestorationLeaseUntil: "",
                    stockRestorationLastError: "",
                },
                $push: {
                    activityHistory: {
                        type: "order.stock_restored",
                        createdAt: new Date(),
                    },
                },
            },
        );
        if (!completed.matchedCount) {
            throw new Error("Stock restoration lease was lost before completion could be recorded");
        }
        return { claimed: true, restored: true, pending: false };
    } catch (error) {
        await setRestorationFailure(orders, claimed._id, leaseOwner, error);
        return { claimed: true, restored: false, pending: true, error: error.message };
    }
};

const recoverPendingCODStockRestorations = async (db, limit = RECOVERY_BATCH_SIZE) => {
    const now = new Date();
    const pending = await db.collection("Orders").find(
        {
            paymentMethod: "cod",
            orderStatus: "cancelled",
            stockRestorationPending: true,
            stockRestored: { $ne: true },
            $or: [
                { stockRestorationLeaseUntil: { $exists: false } },
                { stockRestorationLeaseUntil: { $lte: now } },
            ],
        },
        { projection: { _id: 1 } },
    ).sort({ stockRestorationFailedAt: 1, _id: 1 }).limit(limit).toArray();

    const results = [];
    for (const order of pending) {
        results.push(await restoreCancelledCODStock(db, order._id));
    }
    return results;
};

let recoveryTimer;

const startCODStockRestorationRecovery = (ConnectDb) => {
    if (recoveryTimer) return recoveryTimer;
    const run = async () => {
        try {
            const results = await recoverPendingCODStockRestorations(await ConnectDb());
            const failures = results.filter((result) => result.pending);
            if (failures.length) {
                console.error("COD stock restoration recovery left pending orders:", failures.length);
            }
        } catch (error) {
            console.error(
                "COD stock restoration recovery failed:",
                error?.message || error?.name || "Unknown error",
            );
        }
    };
    recoveryTimer = setInterval(run, RECOVERY_INTERVAL_MS);
    recoveryTimer.unref?.();
    void run();
    return recoveryTimer;
};

module.exports = {
    groupOrderItemsByProduct,
    restoreCancelledCODStock,
    recoverPendingCODStockRestorations,
    startCODStockRestorationRecovery,
};
