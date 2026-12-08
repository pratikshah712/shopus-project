const { ObjectId } = require("mongodb");
const { randomUUID } = require("node:crypto");
const { ConnectDb } = require("../config/connectDb");
const { publishActivity } = require("../services/notificationService");
const {
    getDeliveredAt,
    isWithinReturnWindow,
    getRemainingQuantity,
    calculateRequestAmount,
    hasRefundCapacity,
} = require("../services/returnRequests");
const { getRazorpayClient } = require("./Razorpay.controller");

const ensureReturnRequestIndexes = async (requests) => Promise.all([
    requests.createIndex(
        { activeItemKey: 1 },
        {
            unique: true,
            partialFilterExpression: { activeItemKey: { $type: "string" } },
            name: "return_request_active_order_item",
        },
    ),
    requests.createIndex({ userId: 1, createdAt: -1 }, { name: "return_request_user_created" }),
    requests.createIndex({ sellerIds: 1, createdAt: -1 }, { name: "return_request_seller_created" }),
    requests.createIndex({ orderId: 1, productId: 1, status: 1 }, { name: "return_request_order_item_status" }),
]);

const getUserId = (req) => {
    const id = req.user?._id || req.user?.id;
    return id && ObjectId.isValid(String(id)) ? new ObjectId(String(id)) : null;
};

const getRequestOrderItem = (order, productId) => (order.items || []).find(
    (item) => String(item.productId) === String(productId),
);

const getSellerIds = async (db, item) => {
    const ids = new Set();
    const storedId = item.sellerId;
    if (storedId && ObjectId.isValid(String(storedId))) ids.add(String(storedId));
    if (ids.size) return [...ids];
    if (!ObjectId.isValid(String(item.productId || ""))) return [];
    const product = await db.collection("Products").findOne(
        { _id: new ObjectId(String(item.productId)) },
        { projection: { sellerId: 1, ownerId: 1 } },
    );
    const sellerId = product?.sellerId || product?.ownerId;
    return sellerId && ObjectId.isValid(String(sellerId)) ? [String(sellerId)] : [];
};

const getRequestsForOrderItem = (requests, orderId, productId) => requests.find({
    orderId,
    productId: ObjectId.isValid(String(productId || ""))
        ? { $in: [productId, new ObjectId(String(productId)), String(productId)] }
        : productId,
}, { projection: { quantity: 1, amount: 1, status: 1, providerRefundId: 1 } }).toArray();

const GetEligibleReturnOrders = async (req, res) => {
    try {
        const userId = getUserId(req);
        const db = await ConnectDb();
        const orders = await db.collection("Orders").find({
            userId,
            orderStatus: "delivered",
        }).sort({ _id: -1 }).limit(100).toArray();
        const requests = db.collection("ReturnRequests");
        await ensureReturnRequestIndexes(requests);
        const now = new Date();
        const data = [];
        for (const order of orders) {
            if (!isWithinReturnWindow(order, now)) continue;
            const items = [];
            for (const item of order.items || []) {
                const itemRequests = await getRequestsForOrderItem(requests, order._id, item.productId);
                const remainingQuantity = getRemainingQuantity(item, itemRequests);
                if (!remainingQuantity) continue;
                items.push({
                    productId: item.productId,
                    name: item.name || "Product",
                    quantity: Number(item.quantity) || 0,
                    remainingQuantity,
                    unitPrice: Number(item.price) || 0,
                });
            }
            if (items.length) data.push({ orderId: order._id, deliveredAt: getDeliveredAt(order), items });
        }
        return res.status(200).send({ success: true, data });
    } catch (error) {
        console.error("Failed to fetch eligible return orders:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch eligible orders" });
    }
};

const CreateReturnRequest = async (req, res) => {
    let orderId;
    let lockOwner;
    try {
        const userId = getUserId(req);
        const { orderId: rawOrderId, productId: rawProductId, quantity, kind, reason, description = "" } = req.body;
        if (!ObjectId.isValid(String(rawOrderId || "")) || !ObjectId.isValid(String(rawProductId || ""))) {
            return res.status(400).send({ success: false, message: "Valid order and product IDs are required" });
        }
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100) {
            return res.status(400).send({ success: false, message: "Quantity must be a whole number between 1 and 100" });
        }
        if (!["refund", "return"].includes(kind) ||
            typeof reason !== "string" || !reason.trim() || reason.trim().length > 500 ||
            typeof description !== "string" || description.length > 2000) {
            return res.status(400).send({ success: false, message: "Provide a request type, reason, and valid description" });
        }

        const db = await ConnectDb();
        const orders = db.collection("Orders");
        const requests = db.collection("ReturnRequests");
        await ensureReturnRequestIndexes(requests);
        orderId = new ObjectId(rawOrderId);
        const productId = new ObjectId(rawProductId);
        lockOwner = randomUUID();
        const now = new Date();
        const lockedOrder = await orders.findOneAndUpdate(
            {
                _id: orderId,
                userId,
                orderStatus: "delivered",
                $or: [
                    { returnRequestLockUntil: { $exists: false } },
                    { returnRequestLockUntil: { $lte: now } },
                ],
            },
            { $set: { returnRequestLockOwner: lockOwner, returnRequestLockUntil: new Date(now.getTime() + 30_000) } },
            { returnDocument: "after" },
        );
        if (!lockedOrder) {
            const order = await orders.findOne({ _id: orderId, userId }, { projection: { orderStatus: 1 } });
            return order
                ? res.status(409).send({ success: false, message: "Order is not available for a return request or another request is in progress" })
                : res.status(404).send({ success: false, message: "Order not found" });
        }
        if (!isWithinReturnWindow(lockedOrder, now)) {
            return res.status(409).send({ success: false, message: "Requests must be submitted within seven days of delivery; the delivery date may be unavailable for an older order" });
        }
        if (
            lockedOrder.paymentMethod !== "cod" &&
            (lockedOrder.paymentMethod !== "razorpay" || !["paid", "partially_refunded"].includes(lockedOrder.paymentStatus))
        ) {
            return res.status(409).send({ success: false, message: "This order is not eligible for a refund or return request" });
        }
        const item = getRequestOrderItem(lockedOrder, productId);
        if (!item) return res.status(404).send({ success: false, message: "Order item not found" });

        const itemRequests = await getRequestsForOrderItem(requests, orderId, productId);
        if (quantity > getRemainingQuantity(item, itemRequests)) {
            return res.status(409).send({ success: false, message: "Requested quantity exceeds the remaining eligible quantity" });
        }
        const amount = calculateRequestAmount(item, quantity);
        if (amount === null) return res.status(409).send({ success: false, message: "Order item price is invalid" });

        const orderRequests = await requests.find({
            orderId,
            status: { $nin: ["rejected", "cancelled"] },
        }, { projection: { amount: 1, providerRefundId: 1 } }).toArray();
        const linkedRefundIds = new Set(orderRequests.map((request) => request.providerRefundId).filter(Boolean));
        const legacyRefundAmount = lockedOrder.refund?.status === "processed" &&
            !linkedRefundIds.has(lockedOrder.refund.id)
            ? Number(lockedOrder.refund.amount || 0)
            : 0;
        if (lockedOrder.paymentMethod === "razorpay") {
            const priorAmounts = [...orderRequests.map((request) => request.amount || 0), legacyRefundAmount];
            if (!hasRefundCapacity(lockedOrder.total, priorAmounts, amount)) {
                return res.status(409).send({ success: false, message: "Requested refund exceeds the remaining paid amount" });
            }
        }

        const sellerIds = await getSellerIds(db, item);
        const activeItemKey = `${userId}:${orderId}:${productId}`;
        const request = {
            userId,
            orderId,
            productId,
            productName: String(item.name || "Product").slice(0, 200),
            sellerIds,
            quantity,
            unitPrice: Number(item.price),
            amount,
            paymentMethod: lockedOrder.paymentMethod,
            kind,
            reason: reason.trim(),
            description: description.trim(),
            status: "pending",
            activeItemKey,
            createdAt: now,
            updatedAt: now,
        };
        const inserted = await requests.insertOne(request);
        const savedRequest = { ...request, _id: inserted.insertedId };
        void publishActivity({
            db,
            type: "refund.initiated",
            sourceType: "return_request",
            sourceId: inserted.insertedId,
            userId,
            sellerIds,
            admin: true,
            eventKey: "requested",
        });
        return res.status(201).send({ success: true, message: "Request submitted", data: savedRequest });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).send({ success: false, message: "A request for this order item is already being processed" });
        }
        console.error("Failed to create return request:", error.message);
        return res.status(500).send({ success: false, message: "Unable to submit request" });
    } finally {
        if (orderId && lockOwner) {
            try {
                const db = await ConnectDb();
                await db.collection("Orders").updateOne(
                    { _id: orderId, returnRequestLockOwner: lockOwner },
                    { $unset: { returnRequestLockOwner: "", returnRequestLockUntil: "" } },
                );
            } catch (error) {
                console.error("Unable to release return request lock:", error.name || "Error");
            }
        }
    }
};

const GetCustomerReturnRequests = async (req, res) => {
    try {
        const db = await ConnectDb();
        const requests = db.collection("ReturnRequests");
        await ensureReturnRequestIndexes(requests);
        const data = await requests.find({ userId: getUserId(req) })
            .sort({ createdAt: -1 }).limit(100).toArray();
        return res.status(200).send({ success: true, data });
    } catch (error) {
        console.error("Failed to fetch customer requests:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch requests" });
    }
};

const CancelCustomerReturnRequest = async (req, res) => {
    try {
        const { requestId } = req.params;
        if (!ObjectId.isValid(requestId)) return res.status(400).send({ success: false, message: "Invalid request ID" });
        const db = await ConnectDb();
        const result = await db.collection("ReturnRequests").updateOne(
            { _id: new ObjectId(requestId), userId: getUserId(req), status: "pending" },
            { $set: { status: "cancelled", updatedAt: new Date() }, $unset: { activeItemKey: "" } },
        );
        if (!result.matchedCount) return res.status(409).send({ success: false, message: "Only pending requests can be cancelled" });
        return res.status(200).send({ success: true, message: "Request cancelled" });
    } catch (error) {
        console.error("Failed to cancel return request:", error.message);
        return res.status(500).send({ success: false, message: "Unable to cancel request" });
    }
};

const GetSellerReturnRequests = async (req, res) => {
    try {
        const sellerId = String(getUserId(req));
        const db = await ConnectDb();
        const requests = db.collection("ReturnRequests");
        await ensureReturnRequestIndexes(requests);
        const data = await requests.find({ sellerIds: sellerId }, {
            projection: { sellerIds: 0, userId: 0, activeItemKey: 0 },
        }).sort({ createdAt: -1 }).limit(100).toArray();
        return res.status(200).send({ success: true, data });
    } catch (error) {
        console.error("Failed to fetch seller return requests:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch requests" });
    }
};

const GetAdminReturnRequests = async (req, res) => {
    try {
        const allowed = ["pending", "processing", "manual_processing", "manual_completed", "processed", "rejected", "failed", "cancelled"];
        const filter = {};
        if (req.query.status) {
            if (!allowed.includes(req.query.status)) return res.status(400).send({ success: false, message: "Invalid request status" });
            filter.status = req.query.status;
        }
        const db = await ConnectDb();
        const requests = db.collection("ReturnRequests");
        await ensureReturnRequestIndexes(requests);
        const data = await requests.find(filter, { projection: { activeItemKey: 0 } })
            .sort({ createdAt: -1 }).limit(200).toArray();
        return res.status(200).send({ success: true, data });
    } catch (error) {
        console.error("Failed to fetch admin return requests:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch requests" });
    }
};

const UpdateAdminReturnRequest = async (req, res) => {
    let requestId;
    try {
        const { id } = req.params;
        const { action, reason } = req.body;
        if (!ObjectId.isValid(id)) return res.status(400).send({ success: false, message: "Invalid request ID" });
        if (!["approve", "reject", "complete-manual"].includes(action)) {
            return res.status(400).send({ success: false, message: "Invalid request action" });
        }
        if (reason !== undefined && (typeof reason !== "string" || reason.length > 500)) {
            return res.status(400).send({ success: false, message: "Reason must be at most 500 characters" });
        }
        const db = await ConnectDb();
        const requests = db.collection("ReturnRequests");
        requestId = new ObjectId(id);
        const record = await requests.findOne({ _id: requestId });
        if (!record) return res.status(404).send({ success: false, message: "Request not found" });
        const now = new Date();

        if (action === "reject") {
            const result = await requests.updateOne(
                { _id: requestId, status: { $in: ["pending", "failed"] } },
                {
                    $set: { status: "rejected", decision: "rejected", decisionReason: String(reason || "").trim(), reviewedBy: getUserId(req), reviewedAt: now, updatedAt: now },
                    $unset: { activeItemKey: "" },
                },
            );
            if (!result.matchedCount) return res.status(409).send({ success: false, message: "Only pending or definitively failed requests can be rejected" });
        } else if (action === "complete-manual") {
            const result = await requests.updateOne(
                { _id: requestId, status: "manual_processing" },
                {
                    $set: { status: "manual_completed", manualCompletedBy: getUserId(req), manualCompletedAt: now, updatedAt: now },
                    $unset: { activeItemKey: "" },
                },
            );
            if (!result.matchedCount) return res.status(409).send({ success: false, message: "Only manually processing requests can be completed" });
        } else if (record.kind === "return" || record.paymentMethod === "cod") {
            const result = await requests.updateOne(
                { _id: requestId, status: "pending" },
                {
                    $set: {
                        status: "manual_processing",
                        decision: "approved",
                        decisionReason: String(reason || "").trim(),
                        reviewedBy: getUserId(req),
                        reviewedAt: now,
                        updatedAt: now,
                    },
                },
            );
            if (!result.matchedCount) return res.status(409).send({ success: false, message: "Request is no longer pending" });
        } else {
            const orders = db.collection("Orders");
            const order = await orders.findOne({ _id: record.orderId, paymentMethod: "razorpay", paymentId: { $type: "string" } });
            if (!order || !["paid", "partially_refunded"].includes(order.paymentStatus)) {
                return res.status(409).send({ success: false, message: "The linked payment is not eligible for a Razorpay refund" });
            }
            let razorpay;
            try {
                razorpay = getRazorpayClient();
            } catch (error) {
                if (error.code === "RAZORPAY_NOT_CONFIGURED") {
                    return res.status(503).send({ success: false, message: "Razorpay is not configured" });
                }
                throw error;
            }
            const claimed = await requests.updateOne(
                { _id: requestId, status: "pending", paymentMethod: "razorpay" },
                {
                    $set: { status: "processing", decision: "approved", decisionReason: String(reason || "").trim(), reviewedBy: getUserId(req), reviewedAt: now, updatedAt: now },
                },
            );
            if (!claimed.matchedCount) return res.status(409).send({ success: false, message: "Request is no longer pending" });
            let refund;
            try {
                refund = await razorpay.payments.refund(order.paymentId, {
                    amount: Math.round(Number(record.amount) * 100),
                    notes: { orderId: String(order._id), returnRequestId: String(requestId) },
                });
            } catch (error) {
                const statusCode = Number(error.statusCode || error.status);
                const knownFailure = statusCode >= 400 && statusCode < 500;
                await requests.updateOne(
                    { _id: requestId, status: "processing" },
                    {
                        $set: {
                            status: knownFailure ? "failed" : "processing",
                            refundFailureCode: error.code || "REFUND_REQUEST_UNCONFIRMED",
                            refundFailureAt: new Date(),
                            updatedAt: new Date(),
                        },
                    },
                );
                if (error.code === "RAZORPAY_NOT_CONFIGURED") {
                    return res.status(503).send({ success: false, message: "Razorpay is not configured" });
                }
                console.error("Razorpay return request failed:", error.code || error.name || "Error");
                return res.status(502).send({
                    success: false,
                    message: knownFailure
                        ? "Razorpay rejected the refund request"
                        : "Refund status is unconfirmed; reconcile with Razorpay before retrying",
                });
            }
            await requests.updateOne(
                { _id: requestId, status: "processing" },
                { $set: { providerRefundId: refund.id, providerRefundStatus: refund.status, updatedAt: new Date() } },
            );
            void publishActivity({
                db,
                type: "refund.initiated",
                sourceType: "return_request",
                sourceId: requestId,
                userId: record.userId,
                sellerIds: record.sellerIds || [],
                admin: true,
                eventKey: `refund:${refund.id || requestId}`,
            });
        }

        return res.status(200).send({ success: true, message: action === "approve" ? "Request approved for processing" : action === "reject" ? "Request rejected" : "Manual processing marked complete" });
    } catch (error) {
        console.error("Failed to update return request:", error.message);
        return res.status(500).send({ success: false, message: "Unable to update request" });
    }
};

module.exports = {
    ensureReturnRequestIndexes,
    GetEligibleReturnOrders,
    CreateReturnRequest,
    GetCustomerReturnRequests,
    CancelCustomerReturnRequest,
    GetSellerReturnRequests,
    GetAdminReturnRequests,
    UpdateAdminReturnRequest,
};
