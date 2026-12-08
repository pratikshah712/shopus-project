const assert = require("node:assert/strict");
const test = require("node:test");
const { ObjectId } = require("mongodb");
const {
    recoverPendingCODStockRestorations,
    restoreCancelledCODStock,
} = require("./codStockRestoration");

const makeDatabase = ({ products = [], failCompletionOnce = false } = {}) => {
    const orderId = new ObjectId("65f000000000000000000010");
    const order = {
        _id: orderId,
        paymentMethod: "cod",
        orderStatus: "cancelled",
        stockReserved: true,
        stockRestored: false,
        stockRestorationPending: true,
        stockRestorationAttempts: 0,
        items: [
            { productId: new ObjectId("65f000000000000000000001"), quantity: 2 },
            { productId: new ObjectId("65f000000000000000000001"), quantity: 3 },
        ],
    };
    const productMap = new Map(products.map((product) => [String(product._id), product]));
    let shouldFailCompletion = failCompletionOnce;

    const matchesOrder = (filter) => String(filter._id) === String(order._id);
    const orders = {
        async findOneAndUpdate(filter, update) {
            const leaseUntil = order.stockRestorationLeaseUntil;
            if (!matchesOrder(filter) ||
                filter.paymentMethod !== order.paymentMethod ||
                filter.orderStatus !== order.orderStatus ||
                filter.stockRestorationPending !== order.stockRestorationPending ||
                order.stockRestored === true ||
                (leaseUntil && leaseUntil > new Date())) return null;
            Object.assign(order, update.$set);
            order.stockRestorationAttempts += update.$inc.stockRestorationAttempts;
            return { ...order, items: order.items.map((item) => ({ ...item })) };
        },
        async updateOne(filter, update) {
            if (!matchesOrder(filter) ||
                (filter.stockRestorationLeaseOwner && filter.stockRestorationLeaseOwner !== order.stockRestorationLeaseOwner)) {
                return { matchedCount: 0, modifiedCount: 0 };
            }
            if (update.$set?.stockRestored === true && shouldFailCompletion) {
                shouldFailCompletion = false;
                throw new Error("simulated database outage before order completion");
            }
            Object.assign(order, update.$set || {});
            for (const [field, amount] of Object.entries(update.$inc || {})) {
                order[field] = (order[field] || 0) + amount;
            }
            for (const field of Object.keys(update.$unset || {})) delete order[field];
            if (update.$push?.activityHistory) {
                order.activityHistory = [...(order.activityHistory || []), update.$push.activityHistory];
            }
            return { matchedCount: 1, modifiedCount: 1 };
        },
        async findOne(filter) {
            return matchesOrder(filter) ? { ...order } : null;
        },
        find(filter) {
            const matching = filter.stockRestorationPending === true && order.stockRestorationPending === true
                ? [{ _id: order._id }]
                : [];
            const cursor = {
                sort() { return this; },
                limit() { return this; },
                async toArray() { return matching; },
            };
            return cursor;
        },
    };

    const productCollection = {
        async updateOne(filter, update) {
            const product = productMap.get(String(filter._id));
            if (!product || (product.codRestorationOrderIds || []).includes(String(order._id))) {
                return { matchedCount: 0, modifiedCount: 0 };
            }
            product.qty += update.$inc.qty;
            product.codRestorationOrderIds = [
                ...(product.codRestorationOrderIds || []),
                ...Object.values(update.$addToSet),
            ];
            return { matchedCount: 1, modifiedCount: 1 };
        },
        async findOne(filter) {
            const product = productMap.get(String(filter._id));
            return product ? { ...product } : null;
        },
    };

    return {
        orderId,
        order,
        productMap,
        db: {
            collection(name) {
                if (name === "Orders") return orders;
                if (name === "Products") return productCollection;
                throw new Error(`Unexpected collection ${name}`);
            },
        },
    };
};

const reservedProduct = () => ({
    _id: new ObjectId("65f000000000000000000001"),
    qty: 4,
    codRestorationOrderIds: [],
});

test("concurrent COD restoration attempts increment stock only once", async () => {
    const fixture = makeDatabase({ products: [reservedProduct()] });
    const results = await Promise.all([
        restoreCancelledCODStock(fixture.db, fixture.orderId),
        restoreCancelledCODStock(fixture.db, fixture.orderId),
    ]);

    assert.equal(fixture.productMap.get("65f000000000000000000001").qty, 9);
    assert.equal(fixture.order.stockRestored, true);
    assert.equal(results.filter((result) => result.restored).length, 1);
});

test("retry after product increment but failed order completion does not increment twice", async () => {
    const fixture = makeDatabase({ products: [reservedProduct()], failCompletionOnce: true });

    const first = await restoreCancelledCODStock(fixture.db, fixture.orderId);
    assert.equal(first.pending, true);
    assert.equal(fixture.productMap.get("65f000000000000000000001").qty, 9);

    const second = await restoreCancelledCODStock(fixture.db, fixture.orderId);
    assert.equal(second.restored, true);
    assert.equal(fixture.productMap.get("65f000000000000000000001").qty, 9);
});

test("recovery keeps deleted-product restorations pending and completes them after repair", async () => {
    const fixture = makeDatabase();
    const first = await recoverPendingCODStockRestorations(fixture.db);
    assert.equal(first[0].pending, true);
    assert.equal(fixture.order.stockRestorationAttempts, 1);

    fixture.productMap.set("65f000000000000000000001", reservedProduct());
    const retried = await recoverPendingCODStockRestorations(fixture.db);
    assert.equal(retried[0].restored, true);
    assert.equal(fixture.productMap.get("65f000000000000000000001").qty, 9);
});
