const { ObjectId } = require("mongodb");
const { createHash, randomUUID } = require("node:crypto");
const { ConnectDb } = require("../config/connectDb");
const { publishOrderActivity } = require("../services/notificationService");
const { restoreCancelledCODStock } = require("../services/codStockRestoration");
const {
    getPreviousFulfillmentStatus,
    sellerOwnsOrderItem,
} = require("../services/sellerFulfillment");
const {
    checkoutFingerprint,
    checkoutDetailsFingerprint,
    buildCODOrderItems,
} = require("../services/codCheckout");

const ensureCODIndexes = async (orders, idempotencyKeys) => {
    await Promise.all([
        idempotencyKeys.createIndex(
            { expiresAt: 1 },
            { expireAfterSeconds: 2592000, name: "cod_idempotency_expiry" },
        ),
        idempotencyKeys.createIndex(
            { expiresAtExact: 1 },
            { expireAfterSeconds: 0, name: "cod_idempotency_expiry_exact" },
        ),
        orders.createIndex(
            { userId: 1, idempotencyKeyHash: 1 },
            {
                unique: true,
                name: "cod_order_user_idempotency",
                partialFilterExpression: { idempotencyKeyHash: { $type: "string" } },
            },
        ),
        orders.createIndex(
            { userId: 1, cartId: 1, cartRevision: 1 },
            {
                unique: true,
                name: "cod_order_cart_revision",
                partialFilterExpression: { cartRevision: { $type: "number" } },
            },
        ),
    ]);
};

const clearCheckedOutCart = async (carts, cart, cartRevision) => {
    const result = await carts.updateOne(
        {
            _id: cart._id,
            revision: cartRevision,
            items: cart.items,
            checkoutLockKey: cart.checkoutLockKey,
        },
        {
            $set: { items: [], updated_At: new Date().toLocaleDateString() },
            $inc: { revision: 1 },
            $unset: { checkoutLockKey: "", checkoutLockUntil: "" },
        },
    );
    return result.modifiedCount === 1;
};

const completeCODIdempotency = async (idempotencyKeys, keyHash, orderId, leaseOwner) => {
    const result = await idempotencyKeys.updateOne(
        { _id: keyHash, status: "processing", leaseOwner },
        {
            $set: { status: "completed", orderId, completedAt: new Date() },
            $unset: { leaseOwner: "", leaseExpiresAt: "" },
        },
    );
    if (!result.matchedCount) {
        const existing = await idempotencyKeys.findOne({ _id: keyHash });
        if (existing?.status !== "completed" || String(existing.orderId) !== String(orderId)) {
            throw new Error("COD checkout idempotency claim was lost");
        }
    }
};

const findCompletedCODOrder = async (orders, userId, keyHash, fingerprint) => {
    const order = await orders.findOne({ userId, idempotencyKeyHash: keyHash });
    if (!order) return null;
    if (order.checkoutFingerprint !== fingerprint) {
        const error = new Error("This idempotency key was already used for a different checkout");
        error.status = 409;
        throw error;
    }
    return order;
};

let PlaceOrder = async (req, res) => {
    let idempotencyRecordId = null;
    let leaseOwner = null;
    let lockedCart = null;
    let lockedCartKey = null;
    try {
        let db = await ConnectDb();
        let CartCollection = db.collection("Cart");
        let OrdersCollection = db.collection("Orders");
        let ProductCollection = db.collection("Products");
        let IdempotencyKeys = db.collection("CODIdempotencyKeys");
        let userId = req.user?._id || req.user?.id;

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Please login to place an order",
            });
        }

        let userObjectId = new ObjectId(userId.toString());
        let { billing, paymentMethod, shipping } = req.body;
        const idempotencyKey = String(req.headers["idempotency-key"] || "").trim();
        if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
            return res.status(400).send({
                success: false,
                message: "A valid idempotency key is required",
            });
        }

        if (!paymentMethod || paymentMethod !== "cod") {
            return res.status(400).send({
                success: false,
                message: "Only Cash on Delivery is available right now",
            });
        }

        const billingFields = ["firstName", "lastName", "email", "phone", "country", "address", "city", "zip"];
        if (!billing || billingFields.some((field) => (
            typeof billing[field] !== "string" || !billing[field].trim() || billing[field].trim().length > 250
        ))) {
            return res.status(400).send({
                success: false,
                message: "All billing details are required",
            });
        }

        const normalizedBilling = Object.fromEntries(
            billingFields.map((field) => [field, billing[field].trim()]),
        );
        const normalizedShipping = shipping && typeof shipping === "object" && !Array.isArray(shipping)
            ? Object.fromEntries(Object.entries(shipping)
                .filter(([key, value]) => ["address", "city", "zip", "country", "state"].includes(key) && typeof value === "string")
                .map(([key, value]) => [key, value.trim().slice(0, 250)]))
            : null;

        await ensureCODIndexes(OrdersCollection, IdempotencyKeys);
        const detailsFingerprint = checkoutDetailsFingerprint(normalizedBilling, normalizedShipping);
        const keyHash = createHash("sha256")
            .update(`${String(userObjectId)}:${idempotencyKey}`)
            .digest("hex");
        idempotencyRecordId = keyHash;
        leaseOwner = randomUUID();
        lockedCartKey = leaseOwner;
        let cart = await CartCollection.findOne({ userId: userObjectId });
        if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
            const completedOrder = await OrdersCollection.findOne({
                userId: userObjectId,
                idempotencyKeyHash: keyHash,
            });
            if (completedOrder) {
                if (completedOrder.checkoutDetailsFingerprint !== detailsFingerprint) {
                    return res.status(409).send({
                        success: false,
                        message: "This idempotency key was already used for a different checkout",
                    });
                }
                return res.status(200).send({
                    success: true,
                    message: "Order was already placed",
                    data: {
                        orderId: completedOrder._id,
                        total: completedOrder.total,
                        paymentMethod: "cod",
                        orderStatus: completedOrder.orderStatus,
                    },
                });
            }
            const existingKeyRecord = await IdempotencyKeys.findOne({ _id: keyHash, userId: userObjectId });
            if (existingKeyRecord?.status === "processing") {
                return res.status(409).send({ success: false, message: "This checkout is already being processed" });
            }
            if (existingKeyRecord?.status === "completed") {
                return res.status(503).send({ success: false, message: "Completed checkout record is awaiting reconciliation" });
            }
            return res.status(400).send({ success: false, message: "Your cart is empty" });
        }
        if (!Number.isInteger(cart.revision)) {
            await CartCollection.updateOne(
                { _id: cart._id, revision: { $exists: false } },
                { $set: { revision: 0 } },
            );
            cart = await CartCollection.findOne({ _id: cart._id });
        }
        const cartRevision = cart.revision;
        if (!Number.isInteger(cartRevision) || cartRevision < 0) {
            return res.status(409).send({ success: false, message: "Cart changed; reload checkout and try again" });
        }

        const fingerprint = checkoutFingerprint(cart.items, normalizedBilling, normalizedShipping);
        const keyRecord = await IdempotencyKeys.findOne({ _id: keyHash });
        if (keyRecord && keyRecord.fingerprint !== fingerprint) {
            return res.status(409).send({
                success: false,
                message: "This idempotency key was already used for a different checkout",
            });
        }

        const alreadyCreated = await findCompletedCODOrder(
            OrdersCollection,
            userObjectId,
            keyHash,
            fingerprint,
        );
        if (alreadyCreated) {
            if (alreadyCreated.cartRevision === cartRevision &&
                String(alreadyCreated.cartId) === String(cart._id) &&
                alreadyCreated.checkoutLockOwner &&
                cart.checkoutLockKey === alreadyCreated.checkoutLockOwner) {
                await clearCheckedOutCart(CartCollection, cart, cartRevision);
            }
            return res.status(200).send({
                success: true,
                message: "Order was already placed",
                data: {
                    orderId: alreadyCreated._id,
                    total: alreadyCreated.total,
                    paymentMethod: "cod",
                    orderStatus: alreadyCreated.orderStatus,
                },
            });
        }

        const now = new Date();
        const cartLock = await CartCollection.updateOne(
            {
                _id: cart._id,
                revision: cartRevision,
                items: cart.items,
                $or: [
                    { checkoutLockUntil: { $exists: false } },
                    { checkoutLockUntil: { $lte: now } },
                ],
            },
            {
                $set: {
                    checkoutLockKey: leaseOwner,
                    checkoutLockUntil: new Date(now.getTime() + 5 * 60 * 1000),
                },
            },
        );
        if (!cartLock.matchedCount) {
            return res.status(409).send({ success: false, message: "Cart is being changed or checked out" });
        }
        lockedCart = { ...cart, checkoutLockKey: leaseOwner };

        let claimed = false;
        if (!keyRecord) {
            try {
                await IdempotencyKeys.insertOne({
                    _id: keyHash,
                    userId: userObjectId,
                    status: "processing",
                    fingerprint,
                    cartId: cart._id,
                    cartRevision,
                    leaseOwner,
                    leaseExpiresAt: new Date(now.getTime() + 5 * 60 * 1000),
                    createdAt: now,
                    expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
                    expiresAtExact: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
                });
                claimed = true;
            } catch (error) {
                if (error.code !== 11000) throw error;
            }
        } else if (keyRecord.status === "completed") {
            await CartCollection.updateOne(
                { _id: cart._id, checkoutLockKey: leaseOwner },
                { $unset: { checkoutLockKey: "", checkoutLockUntil: "" } },
            );
            return res.status(503).send({ success: false, message: "Completed checkout record is awaiting reconciliation" });
        } else if (keyRecord.status === "processing" && keyRecord.leaseExpiresAt > now) {
            await CartCollection.updateOne(
                { _id: cart._id, checkoutLockKey: leaseOwner },
                { $unset: { checkoutLockKey: "", checkoutLockUntil: "" } },
            );
            return res.status(409).send({ success: false, message: "This checkout is already being processed" });
        } else {
            const result = await IdempotencyKeys.updateOne(
                {
                    _id: keyHash,
                    fingerprint,
                    $or: [
                        { status: "failed" },
                        { status: "processing", leaseExpiresAt: { $lte: now } },
                        { status: "processing", leaseExpiresAt: { $exists: false } },
                    ],
                },
                {
                    $set: {
                        status: "processing",
                        leaseOwner,
                        leaseExpiresAt: new Date(now.getTime() + 5 * 60 * 1000),
                        cartId: cart._id,
                        cartRevision,
                        updatedAt: now,
                    },
                    $unset: { failure: "" },
                },
            );
            claimed = result.modifiedCount === 1;
        }
        if (!claimed) {
            const recovered = await findCompletedCODOrder(OrdersCollection, userObjectId, keyHash, fingerprint);
            if (recovered) {
                await IdempotencyKeys.updateOne(
                    { _id: keyHash, fingerprint },
                    { $set: { status: "completed", orderId: recovered._id, completedAt: new Date() }, $unset: { leaseOwner: "", leaseExpiresAt: "" } },
                );
                if (recovered.cartRevision === cartRevision && String(recovered.cartId) === String(cart._id)) {
                    await clearCheckedOutCart(CartCollection, lockedCart, cartRevision);
                }
                return res.status(200).send({
                    success: true,
                    message: "Order was already placed",
                    data: {
                        orderId: recovered._id,
                        total: recovered.total,
                        paymentMethod: "cod",
                        orderStatus: recovered.orderStatus,
                    },
                });
            }
            await CartCollection.updateOne(
                { _id: cart._id, checkoutLockKey: leaseOwner },
                { $unset: { checkoutLockKey: "", checkoutLockUntil: "" } },
            );
            return res.status(409).send({ success: false, message: "This checkout is already being processed" });
        }

        const itemIds = cart.items.map((item) => {
            if (!item.productId || !ObjectId.isValid(item.productId.toString())) {
                const error = new Error("A cart item is invalid");
                error.status = 400;
                throw error;
            }
            return new ObjectId(item.productId.toString());
        });
        const products = await ProductCollection.find({ _id: { $in: [...new Map(itemIds.map((id) => [String(id), id])).values()] } }).toArray();
        const { orderItems, totalPaise } = buildCODOrderItems(cart.items, products, {
            cartId: cart._id,
            cartRevision,
        });

        let shippingCharge = 0;
        let subtotal = totalPaise / 100;
        let total = subtotal + shippingCharge;
        let displayDate = new Date().toLocaleDateString();

        let order = {
            userId: userObjectId,
            items: orderItems,
            billing: normalizedBilling,
            shipping: normalizedShipping,
            paymentMethod: "cod",
            paymentStatus: "pending",
            orderStatus: "placed",
            subtotal,
            shippingCharge,
            total,
            add_At: displayDate,
            updated_At: displayDate,
            idempotencyKeyHash: keyHash,
            checkoutFingerprint: fingerprint,
            checkoutDetailsFingerprint: detailsFingerprint,
            cartId: cart._id,
            cartRevision,
            checkoutLockOwner: leaseOwner,
            stockReserved: true,
            stockReservationModel: "cart-reserved-v1",
            activityHistory: [{
                type: "order.placed",
                status: "placed",
                actorRole: "user",
                actorId: userObjectId,
                createdAt: new Date(),
            }],
        };

        const renewedLock = await CartCollection.updateOne(
            {
                _id: cart._id,
                revision: cartRevision,
                checkoutLockKey: leaseOwner,
            },
            { $set: { checkoutLockUntil: new Date(Date.now() + 5 * 60 * 1000) } },
        );
        if (!renewedLock.matchedCount) {
            const conflict = new Error("Cart checkout lease expired; retry checkout");
            conflict.status = 409;
            throw conflict;
        }

        let result;
        let insertedNewOrder = false;
        try {
            const inserted = await OrdersCollection.insertOne(order);
            result = { ...order, _id: inserted.insertedId };
            insertedNewOrder = true;
        } catch (error) {
            if (error.code !== 11000) throw error;
            const sameKeyOrder = await findCompletedCODOrder(
                OrdersCollection,
                userObjectId,
                keyHash,
                fingerprint,
            );
            if (sameKeyOrder) {
                result = sameKeyOrder;
            } else {
                const cartOrder = await OrdersCollection.findOne({
                    userId: userObjectId,
                    cartId: cart._id,
                    cartRevision,
                }, { projection: { _id: 1 } });
                if (cartOrder) {
                    const conflict = new Error("This cart has already been checked out");
                    conflict.status = 409;
                    throw conflict;
                }
                throw error;
            }
        }

        await completeCODIdempotency(IdempotencyKeys, keyHash, result._id, leaseOwner);

        const cleared = await clearCheckedOutCart(CartCollection, lockedCart, cartRevision);
        if (!cleared) {
            const currentCart = await CartCollection.findOne({ _id: cart._id }, { projection: { revision: 1 } });
            if (currentCart?.revision === cartRevision) {
                throw new Error("Order was created but the unchanged cart could not be cleared");
            }
        }
        if (insertedNewOrder) {
            void publishOrderActivity(db, result, "order.placed", { eventKey: "placed" });
        }

        return res.status(201).send({
            success: true,
            message: "Order placed successfully",
            data: {
                orderId: result._id,
                total: result.total,
                paymentMethod: "cod",
                orderStatus: result.orderStatus,
            },
        });
    } catch (error) {
        if (error.status) {
            if (idempotencyRecordId && leaseOwner) {
                try {
                    const db = await ConnectDb();
                    await db.collection("CODIdempotencyKeys").updateOne(
                        { _id: idempotencyRecordId, status: "processing", leaseOwner },
                        {
                            $set: { status: "failed", failedAt: new Date(), failure: error.message.slice(0, 300) },
                            $unset: { leaseOwner: "", leaseExpiresAt: "" },
                        },
                    );
                } catch (cleanupError) {
                    console.error("Failed to record rejected COD checkout:", cleanupError.message);
                }
            }
            if (lockedCart && lockedCartKey) {
                try {
                    const db = await ConnectDb();
                    await db.collection("Cart").updateOne(
                        { _id: lockedCart._id, checkoutLockKey: lockedCartKey },
                        { $unset: { checkoutLockKey: "", checkoutLockUntil: "" } },
                    );
                } catch (cleanupError) {
                    console.error("Failed to release rejected COD cart lock:", cleanupError.message);
                }
            }
            return res.status(error.status).send({ success: false, message: error.message });
        }
        console.error("COD checkout failed:", error.message);
        if (idempotencyRecordId && leaseOwner) {
            try {
                const db = await ConnectDb();
                const keys = db.collection("CODIdempotencyKeys");
                const orders = db.collection("Orders");
                const existingOrder = await orders.findOne({ idempotencyKeyHash: idempotencyRecordId });
                if (existingOrder) {
                    await completeCODIdempotency(keys, idempotencyRecordId, existingOrder._id, leaseOwner);
                    if (existingOrder.checkoutLockOwner === leaseOwner && lockedCart) {
                        await clearCheckedOutCart(db.collection("Cart"), lockedCart, lockedCart.revision);
                    }
                } else {
                    const marked = await keys.updateOne(
                        { _id: idempotencyRecordId, status: "processing", leaseOwner },
                        {
                            $set: { status: "failed", failedAt: new Date(), failure: error.message.slice(0, 300) },
                            $unset: { leaseOwner: "", leaseExpiresAt: "" },
                        },
                    );
                    if (!marked.matchedCount) {
                        console.error("COD checkout failure could not be recorded because the lease changed");
                    }
                }
            } catch (cleanupError) {
                console.error("Failed to reconcile COD checkout failure:", cleanupError.message);
            }
        }
        if (lockedCart && lockedCartKey) {
            try {
                const db = await ConnectDb();
                const existingOrder = idempotencyRecordId
                    ? await db.collection("Orders").findOne({ idempotencyKeyHash: idempotencyRecordId })
                    : null;
                if (!existingOrder) {
                    await db.collection("Cart").updateOne(
                        { _id: lockedCart._id, checkoutLockKey: lockedCartKey },
                        { $unset: { checkoutLockKey: "", checkoutLockUntil: "" } },
                    );
                }
            } catch (cleanupError) {
                console.error("Failed to release COD cart lock:", cleanupError.message);
            }
        }
        return res.status(500).send({
            success: false,
            message: "Internal server error",
        });
    }
};

let GetOrders = async (req, res) => {
    try {
        let db = await ConnectDb();
        let OrdersCollection = db.collection("Orders");

        let userId = req.user?._id || req.user?.id;

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Please login to view orders",
            });
        }

        let orders = await OrdersCollection.find({
            userId: new ObjectId(userId.toString()),
        })
            .sort({ _id: -1 })
            .toArray();

        return res.status(200).send({
            success: true,
            message: "Orders fetched successfully",
            data: orders,
        });
    } catch (error) {
        console.log(error);
        return res.status(500).send({
            success: false,
            message: "Internal server error",
        });
    }
};

let GetSingleOrder = async (req, res) => {
    try {
        let db = await ConnectDb();
        let OrdersCollection = db.collection("Orders");

        let userId = req.user?._id || req.user?.id;
        let { orderId } = req.params;

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Please login to view order",
            });
        }

        if (!orderId || !ObjectId.isValid(orderId)) {
            return res.status(400).send({
                success: false,
                message: "Valid orderId is required",
            });
        }

        let order = await OrdersCollection.findOne({
            _id: new ObjectId(orderId),
            userId: new ObjectId(userId.toString()),
        });

        if (!order) {
            return res.status(404).send({
                success: false,
                message: "Order not found",
            });
        }

        return res.status(200).send({
            success: true,
            message: "Order fetched successfully",
            data: order,
        });
    } catch (error) {
        console.log(error);
        return res.status(500).send({
            success: false,
            message: "Internal server error",
        });
    }
};

const GetSellerOrders = async (req, res) => {
    try {
        const sellerId = req.user?._id || req.user?.id;
        if (!ObjectId.isValid(String(sellerId || ""))) {
            return res.status(401).send({ success: false, message: "Please login" });
        }
        const sellerObjectId = new ObjectId(String(sellerId));
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
        const db = await ConnectDb();
        const products = db.collection("Products");
        const orders = db.collection("Orders");

        const ownedProducts = await products.find({
            $or: [
                { sellerId: sellerObjectId },
                { sellerId: String(sellerObjectId) },
                { ownerId: sellerObjectId },
                { ownerId: String(sellerObjectId) },
            ],
        }, { projection: { _id: 1 } }).toArray();
        const ownedProductIds = ownedProducts.map((product) => product._id);
        const ownedProductIdSet = new Set(ownedProductIds.map(String));
        const sellerOrderFilter = {
            $or: [
                { items: { $elemMatch: { sellerId: sellerObjectId } } },
                { items: { $elemMatch: { sellerId: String(sellerObjectId) } } },
                {
                    items: {
                        $elemMatch: {
                            productId: { $in: ownedProductIds },
                            $or: [
                                { sellerId: { $exists: false } },
                                { sellerId: null },
                            ],
                        },
                    },
                },
            ],
        };
        const [allOrders, totalOwnedOrders] = await Promise.all([
            orders.find(sellerOrderFilter)
                .sort({ _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .toArray(),
            orders.countDocuments(sellerOrderFilter),
        ]);

        const data = allOrders.map((order) => ({
            _id: order._id,
            add_At: order.add_At,
            updated_At: order.updated_At,
            items: (order.items || [])
                .filter((item) => sellerOwnsOrderItem(item, sellerObjectId, ownedProductIdSet))
                .map((item) => ({
                    productId: item.productId,
                    name: item.name,
                    imgurl: item.imgurl,
                    quantity: item.quantity,
                    fulfillmentStatus: item.fulfillmentStatus || "placed",
                })),
            fulfillment: {
                name: `${order.billing?.firstName || ""} ${order.billing?.lastName || ""}`.trim(),
                email: order.billing?.email || "",
                phone: order.billing?.phone || "",
                address: order.billing?.address || "",
                city: order.billing?.city || "",
                country: order.billing?.country || "",
                zip: order.billing?.zip || "",
            },
        }));

        return res.status(200).send({
            success: true,
            data,
            pagination: {
                page,
                limit,
                total: totalOwnedOrders,
                pages: Math.ceil(totalOwnedOrders / limit),
            },
        });
    } catch (error) {
        console.error("Failed to fetch seller orders:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch seller orders" });
    }
};

const UpdateSellerOrderItemStatus = async (req, res) => {
    try {
        const sellerId = req.user?._id || req.user?.id;
        const { orderId, productId } = req.params;
        const status = String(req.body.fulfillmentStatus || "").toLowerCase();
        if (!ObjectId.isValid(String(sellerId || "")) ||
            !ObjectId.isValid(orderId) ||
            !ObjectId.isValid(productId)) {
            return res.status(400).send({ success: false, message: "Valid seller, order and product IDs are required" });
        }
        if (!["processing", "shipped", "delivered"].includes(status)) {
            return res.status(400).send({
                success: false,
                message: "Valid fulfillment status is required",
            });
        }
        const expectedStatus = getPreviousFulfillmentStatus(status);

        const db = await ConnectDb();
        const sellerObjectId = new ObjectId(String(sellerId));
        const productObjectId = new ObjectId(productId);
        const orders = db.collection("Orders");
        const order = await orders.findOne({
            _id: new ObjectId(orderId),
            "items.productId": productObjectId,
        });
        if (!order) {
            return res.status(404).send({ success: false, message: "Order not found" });
        }
        if (order.orderStatus === "cancelled") {
            return res.status(409).send({ success: false, message: "Cancelled orders cannot be fulfilled" });
        }

        const itemIndex = (order.items || []).findIndex(
            (item) => String(item.productId) === String(productObjectId),
        );
        if (itemIndex < 0) {
            return res.status(404).send({ success: false, message: "Order item not found" });
        }
        const orderItem = order.items[itemIndex];
        if (!orderItem.sellerId) {
            const ownedProduct = await db.collection("Products").findOne({
                _id: productObjectId,
                $or: [
                    { sellerId: sellerObjectId },
                    { sellerId: String(sellerObjectId) },
                    { ownerId: sellerObjectId },
                    { ownerId: String(sellerObjectId) },
                ],
            }, { projection: { _id: 1 } });
            if (!ownedProduct) {
                return res.status(404).send({ success: false, message: "Order item not found" });
            }
        } else if (!sellerOwnsOrderItem(orderItem, sellerObjectId, new Set())) {
            return res.status(404).send({ success: false, message: "Order item not found" });
        }
        const result = await orders.updateOne(
            {
                _id: order._id,
                [`items.${itemIndex}.productId`]: productObjectId,
                [`items.${itemIndex}.fulfillmentStatus`]: expectedStatus === "placed"
                    ? { $in: ["placed", null] }
                    : expectedStatus,
                orderStatus: { $ne: "cancelled" },
            },
            {
                $set: {
                    [`items.${itemIndex}.fulfillmentStatus`]: status,
                    updated_At: new Date().toLocaleDateString(),
                },
                $push: {
                    activityHistory: {
                        type: "order.item_status_changed",
                        status,
                        productId: productObjectId,
                        actorRole: "seller",
                        actorId: sellerObjectId,
                        createdAt: new Date(),
                    },
                },
            },
        );
        if (!result.matchedCount) {
            return res.status(409).send({
                success: false,
                message: `Fulfillment cannot transition to ${status}`,
            });
        }
        return res.status(200).send({
            success: true,
            message: "Seller fulfillment status updated",
            data: { orderId: order._id, productId: productObjectId, fulfillmentStatus: status },
        });
    } catch (error) {
        console.error("Failed to update seller fulfillment:", error.message);
        return res.status(500).send({ success: false, message: "Unable to update fulfillment status" });
    }
};

const GetAdminOrders = async (req, res) => {
    try {
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
        const allowedStatuses = ["placed", "processing", "shipped", "delivered", "cancelled"];
        const status = req.query.status;
        if (status !== undefined && !allowedStatuses.includes(status)) {
            return res.status(400).send({ success: false, message: "Invalid order status filter" });
        }
        const filter = status ? { orderStatus: status } : {};
        const db = await ConnectDb();
        const orders = db.collection("Orders");
        const [data, total] = await Promise.all([
            orders.find(filter).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
            orders.countDocuments(filter),
        ]);

        return res.status(200).send({
            success: true,
            data,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        });
    } catch (error) {
        console.error("Failed to fetch admin orders:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch orders" });
    }
};

const GetAvailablePaymentMethods = async (_req, res) => {
    const razorpayConfigured = Boolean(
        process.env.RAZORPAY_KEY_ID?.trim() &&
        process.env.RAZORPAY_KEY_SECRET?.trim()
    );

    return res.status(200).send({
        success: true,
        data: {
            cod: true,
            razorpay: razorpayConfigured,
        },
    });
};

const CancelCODOrder = async (req, res) => {
    try {
        const db = await ConnectDb();
        const orders = db.collection("Orders");
        const { orderId } = req.params;
        if (!ObjectId.isValid(orderId)) {
            return res.status(400).send({ success: false, message: "Valid order ID is required" });
        }

        const role = String(req.user.role || "").toLowerCase();
        const isAdmin = role === "admin";
        const actorId = req.user?._id || req.user?.id;
        if (!ObjectId.isValid(String(actorId || ""))) {
            return res.status(401).send({ success: false, message: "Please login" });
        }
        const actorObjectId = new ObjectId(String(actorId));
        const objectOrderId = new ObjectId(orderId);
        let filter = {
            _id: objectOrderId,
            paymentMethod: "cod",
            orderStatus: { $in: ["placed", "processing"] },
            stockReserved: { $ne: false },
            stockRestored: { $ne: true },
        };
        if (!isAdmin) {
            const userId = req.user?._id || req.user?.id;
            if (!ObjectId.isValid(String(userId || ""))) {
                return res.status(401).send({ success: false, message: "Please login" });
            }
            filter.userId = new ObjectId(String(userId));
        }

        const now = new Date();
        const cancelledOrder = await orders.findOneAndUpdate(
            filter,
            {
                $set: {
                    orderStatus: "cancelled",
                    paymentStatus: "cancelled",
                    updated_At: now.toLocaleDateString(),
                    stockRestored: false,
                    stockRestorationPending: true,
                    stockReserved: true,
                },
                $push: {
                    activityHistory: {
                        type: "order.cancelled",
                        status: "cancelled",
                        actorRole: role,
                        actorId: actorObjectId,
                        reason: typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "",
                        createdAt: now,
                    },
                },
            },
            { returnDocument: "after" },
        );

        if (!cancelledOrder) {
            const existing = await orders.findOne({
                _id: objectOrderId,
                ...(isAdmin ? {} : { userId: actorObjectId }),
            });
            if (!existing) {
                return res.status(404).send({ success: false, message: "Order not found" });
            }
            if (existing.orderStatus === "cancelled") {
                if (existing.stockRestored !== true) {
                    await restoreCancelledCODStock(db, existing._id);
                }
                return res.status(200).send({
                    success: true,
                    message: "Order is already cancelled",
                    data: { orderId: existing._id, orderStatus: "cancelled" },
                });
            }
            if (existing.orderStatus === "delivered") {
                return res.status(409).send({ success: false, message: "Delivered orders cannot be cancelled" });
            }
            if (existing.paymentMethod !== "cod") {
                return res.status(409).send({ success: false, message: "Only COD orders can use this cancellation workflow" });
            }
            if (existing.stockReserved === false) {
                return res.status(409).send({ success: false, message: "This order has no recorded stock reservation" });
            }
            return res.status(409).send({ success: false, message: "This order can no longer be cancelled" });
        }

        void publishOrderActivity(db, cancelledOrder, "order.status_changed", {
            eventKey: "status:cancelled",
            status: "cancelled",
        });
        const restoration = await restoreCancelledCODStock(db, cancelledOrder._id);
        return res.status(200).send({
            success: true,
            message: restoration.restored
                ? "Order cancelled successfully"
                : "Order cancelled, but stock restoration is pending",
            data: {
                orderId: cancelledOrder._id,
                orderStatus: "cancelled",
                stockRestored: restoration.restored,
            },
        });
    } catch (error) {
        console.error("Failed to cancel COD order:", error.message);
        return res.status(500).send({ success: false, message: "Unable to cancel order" });
    }
};

const UpdateOrderStatus = async (req, res) => {
    try {
        const { orderId } = req.params;
        const orderStatus = String(req.body.orderStatus || "");
        const allowedStatuses = ["placed", "processing", "shipped", "delivered", "cancelled"];

        if (!ObjectId.isValid(orderId)) {
            return res.status(400).send({ success: false, message: "Valid order ID is required" });
        }
        if (!allowedStatuses.includes(orderStatus)) {
            return res.status(400).send({ success: false, message: "Valid order status is required" });
        }

        const carrier = String(req.body.carrier || "").trim();
        const trackingNumber = String(req.body.trackingNumber || "").trim();
        if (orderStatus === "shipped" && (!carrier || !trackingNumber)) {
            return res.status(400).send({ success: false, message: "Carrier and tracking number are required when shipping an order" });
        }

        const db = await ConnectDb();
        const orders = db.collection("Orders");
        const update = {
            orderStatus,
            updated_At: new Date().toLocaleDateString(),
        };
        if (carrier && trackingNumber) {
            update.tracking = { carrier, trackingNumber };
        }

        const existingOrder = await orders.findOne({ _id: new ObjectId(orderId) });
        if (!existingOrder) {
            return res.status(404).send({ success: false, message: "Order not found" });
        }
        if (existingOrder.orderStatus === "cancelled") {
            return res.status(409).send({ success: false, message: "Cancelled orders cannot change status" });
        }
        if (existingOrder.orderStatus === "delivered" && orderStatus !== "delivered") {
            return res.status(409).send({ success: false, message: "Delivered orders cannot revert to another status" });
        }
        if (orderStatus === "delivered" && existingOrder.orderStatus !== "delivered") {
            update.deliveredAt = new Date();
        }
        const allowedTransitions = {
            placed: ["processing", "cancelled"],
            processing: ["shipped", "cancelled"],
            shipped: ["delivered"],
            delivered: ["delivered"],
        };
        if (!allowedTransitions[existingOrder.orderStatus]?.includes(orderStatus)) {
            return res.status(409).send({
                success: false,
                message: `Order cannot transition from ${existingOrder.orderStatus} to ${orderStatus}`,
            });
        }
        if (orderStatus === "cancelled") {
            if (existingOrder.paymentMethod !== "cod") {
                return res.status(409).send({ success: false, message: "Online payment orders must use the refund workflow" });
            }
            return CancelCODOrder(req, res);
        }
        const result = await orders.updateOne(
            { _id: new ObjectId(orderId), orderStatus: existingOrder.orderStatus },
            {
                $set: update,
                $push: {
                    activityHistory: {
                        type: "order.status_changed",
                        status: orderStatus,
                        actorRole: "admin",
                        actorId: new ObjectId(String(req.user._id)),
                        createdAt: new Date(),
                    },
                },
            }
        );
        if (!result.matchedCount) {
            const currentOrder = await orders.findOne({ _id: new ObjectId(orderId) }, { projection: { _id: 1 } });
            return currentOrder
                ? res.status(409).send({ success: false, message: "Order changed; refresh and try again" })
                : res.status(404).send({ success: false, message: "Order not found" });
        }
        if (existingOrder.orderStatus !== orderStatus) {
            void publishOrderActivity(db, { ...existingOrder, ...update, _id: new ObjectId(orderId) }, "order.status_changed", {
                eventKey: `status:${orderStatus}`,
                status: orderStatus,
            });
        }

        return res.status(200).send({ success: true, message: "Order updated successfully" });
    } catch (error) {
        console.error("Failed to update order:", error.message);
        return res.status(500).send({ success: false, message: "Unable to update order" });
    }
};

module.exports = {
    PlaceOrder,
    GetOrders,
    GetSingleOrder,
    GetSellerOrders,
    UpdateSellerOrderItemStatus,
    CancelCODOrder,
    GetAdminOrders,
    GetAvailablePaymentMethods,
    UpdateOrderStatus,
};
