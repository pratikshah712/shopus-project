const crypto = require("crypto");
const Razorpay = require("razorpay");
const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");
const { publishActivity, publishOrderActivity } = require("../services/notificationService");

const requiredBillingFields = [
    "firstName",
    "lastName",
    "email",
    "phone",
    "country",
    "address",
    "city",
    "zip",
];

const clearPaymentAttemptCart = async (db, attempt, updatedAt) => {
    const revisionFilter = Number.isInteger(attempt.cartRevision)
        ? { revision: attempt.cartRevision }
        : { revision: { $exists: false } };
    return db.collection("Cart").updateOne(
        {
            userId: attempt.userId,
            ...revisionFilter,
            items: attempt.cartItems,
            $or: [
                { checkoutLockUntil: { $exists: false } },
                { checkoutLockUntil: { $lte: new Date() } },
            ],
        },
        {
            $set: { items: [], updated_At: updatedAt },
            $inc: { revision: 1 },
        },
    );
};

const getRazorpayClient = () => {
    const keyId = process.env.RAZORPAY_KEY_ID?.trim();
    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();

    if (!keyId || !keySecret) {
        const error = new Error("Razorpay is not configured");
        error.code = "RAZORPAY_NOT_CONFIGURED";
        throw error;
    }

    return new Razorpay({ key_id: keyId, key_secret: keySecret });
};

const getRazorpayFailureMessage = (error) => {
    const statusCode = error.statusCode || error.status;
    if (statusCode === 401 || statusCode === 403) {
        return "Razorpay rejected the configured credentials. Verify that the test Key ID and Key Secret match.";
    }
    if (error.code === "ENOTFOUND" || error.code === "ECONNREFUSED" || error.code === "ETIMEDOUT") {
        return "Unable to connect to Razorpay. Check the backend network and try again.";
    }
    return "Razorpay could not start the payment. Please try again.";
};

const getCheckoutDetails = async (db, userId, billing, shipping) => {
    if (!billing || requiredBillingFields.some((field) => !String(billing[field] || "").trim())) {
        const error = new Error("All billing details are required");
        error.status = 400;
        throw error;
    }

    let cart = await db.collection("Cart").findOne({ userId });
    if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
        const error = new Error("Your cart is empty");
        error.status = 400;
        throw error;
    }
    if (!Number.isInteger(cart.revision)) {
        await db.collection("Cart").updateOne(
            { _id: cart._id, revision: { $exists: false } },
            { $set: { revision: 0 } },
        );
        cart = await db.collection("Cart").findOne({ _id: cart._id });
    }
    if (cart.checkoutLockUntil && cart.checkoutLockUntil > new Date()) {
        const error = new Error("Cart is being checked out; try again shortly");
        error.status = 409;
        throw error;
    }

    const productCollection = db.collection("Products");
    const items = [];
    let amountPaise = 0;

    for (const cartItem of cart.items) {
        if (!ObjectId.isValid(cartItem.productId?.toString())) {
            const error = new Error("A cart item is invalid");
            error.status = 400;
            throw error;
        }

        const product = await productCollection.findOne({
            _id: new ObjectId(cartItem.productId.toString()),
        });
        const quantity = Number(cartItem.quantity);
        const pricePaise = Math.round(Number(product?.price) * 100);

        if (
            !product ||
            (product.moderationStatus && product.moderationStatus !== "approved") ||
            !Number.isInteger(quantity) ||
            quantity < 1 ||
            !Number.isSafeInteger(pricePaise) ||
            pricePaise < 1
        ) {
            const error = new Error("A product in your cart is no longer available");
            error.status = 400;
            throw error;
        }

        const lineTotalPaise = pricePaise * quantity;
        if (!Number.isSafeInteger(lineTotalPaise)) {
            const error = new Error("The order total is invalid");
            error.status = 400;
            throw error;
        }

        amountPaise += lineTotalPaise;
        items.push({
            productId: product._id,
            name: product.name || "Product",
            imgurl: product.imgurl || "",
            price: pricePaise / 100,
            quantity,
            total: lineTotalPaise / 100,
            orderItemStatus: 1,
            sellerId: product.sellerId || product.ownerId || null,
        });
    }

    if (!Number.isSafeInteger(amountPaise) || amountPaise < 1) {
        const error = new Error("The order total is invalid");
        error.status = 400;
        throw error;
    }

    const normalizedBilling = Object.fromEntries(
        requiredBillingFields.map((field) => [
            field,
            String(billing[field]).trim(),
        ])
    );

    return {
        cart,
        items,
        amountPaise,
        billing: normalizedBilling,
        shipping: shipping || null,
    };
};

const CreateRazorpayOrder = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({ success: false, message: "Please login to place an order" });
        }

        const db = await ConnectDb();
        const userObjectId = new ObjectId(userId.toString());
        const checkout = await getCheckoutDetails(db, userObjectId, req.body.billing, req.body.shipping);
        const razorpay = getRazorpayClient();
        const currency = "INR";
        const receipt = `checkout_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
        let razorpayOrder;
        try {
            razorpayOrder = await razorpay.orders.create({
                amount: checkout.amountPaise,
                currency,
                receipt,
            });
        } catch (error) {
            error.isRazorpayError = true;
            throw error;
        }

        const paymentAttempts = db.collection("PaymentAttempts");
        await paymentAttempts.createIndex({ razorpayOrderId: 1 }, { unique: true });
        await paymentAttempts.insertOne({
            userId: userObjectId,
            razorpayOrderId: razorpayOrder.id,
            amountPaise: checkout.amountPaise,
            currency,
            items: checkout.items,
            billing: checkout.billing,
            shipping: checkout.shipping,
            cartItems: checkout.cart.items,
            cartRevision: checkout.cart.revision,
            status: "created",
            createdAt: new Date(),
        });

        return res.status(201).send({
            success: true,
            data: {
                key: process.env.RAZORPAY_KEY_ID.trim(),
                razorpayOrderId: razorpayOrder.id,
                amount: checkout.amountPaise,
                currency,
                total: checkout.amountPaise / 100,
                billing: checkout.billing,
                items: checkout.items,
            },
        });
    } catch (error) {
        if (error.status) {
            return res.status(error.status).send({ success: false, message: error.message });
        }
        if (error.code === "RAZORPAY_NOT_CONFIGURED") {
            return res.status(503).send({
                success: false,
                message: "Razorpay is not configured. Add the Razorpay server keys and restart the backend.",
            });
        }

        console.error("Failed to create Razorpay order:", {
            statusCode: error.statusCode || error.status || null,
            code: error.code || error.error?.code || null,
        });
        if (error.isRazorpayError) {
            return res.status(502).send({ success: false, message: getRazorpayFailureMessage(error) });
        }
        return res.status(500).send({ success: false, message: "Unable to save the payment attempt" });
    }
};

const VerifyRazorpayPayment = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({ success: false, message: "Please login to verify payment" });
        }

        const { razorpay_order_id: razorpayOrderId, razorpay_payment_id: razorpayPaymentId, razorpay_signature: signature } = req.body;
        if (
            typeof razorpayOrderId !== "string" ||
            typeof razorpayPaymentId !== "string" ||
            typeof signature !== "string" ||
            !/^[a-f0-9]{64}$/i.test(signature)
        ) {
            return res.status(400).send({ success: false, message: "Invalid payment verification details" });
        }

        const db = await ConnectDb();
        const userObjectId = new ObjectId(userId.toString());
        const ordersCollection = db.collection("Orders");
        const paymentAttempts = db.collection("PaymentAttempts");
        const attempt = await paymentAttempts.findOne({
            razorpayOrderId,
            userId: userObjectId,
        });

        if (!attempt) {
            return res.status(404).send({ success: false, message: "Payment order not found" });
        }

        const razorpay = getRazorpayClient();
        const expectedSignature = crypto
            .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET.trim())
            .update(`${razorpayOrderId}|${razorpayPaymentId}`)
            .digest("hex");
        const expectedSignatureBuffer = Buffer.from(expectedSignature, "hex");
        const signatureBuffer = Buffer.from(signature, "hex");

        if (
            signatureBuffer.length !== expectedSignatureBuffer.length ||
            !crypto.timingSafeEqual(signatureBuffer, expectedSignatureBuffer)
        ) {
            return res.status(400).send({ success: false, message: "Payment signature verification failed" });
        }

        let payment;
        try {
            payment = await razorpay.payments.fetch(razorpayPaymentId);
            if (payment.status === "authorized") {
                payment = await razorpay.payments.capture(razorpayPaymentId, attempt.amountPaise, attempt.currency);
            }
        } catch (error) {
            error.isRazorpayError = true;
            throw error;
        }
        if (
            payment.order_id !== razorpayOrderId ||
            payment.amount !== attempt.amountPaise ||
            payment.currency !== attempt.currency
        ) {
            return res.status(400).send({ success: false, message: "Payment details do not match this order" });
        }

        if (payment.status !== "captured") {
            return res.status(400).send({ success: false, message: "Payment has not been captured" });
        }

        if (attempt.status === "completed" && attempt.orderId) {
            const existingOrder = await ordersCollection.findOne({ _id: attempt.orderId, userId: userObjectId });
            if (existingOrder) {
                return res.status(200).send({
                    success: true,
                    message: "Payment verified successfully",
                    data: { orderId: existingOrder._id, total: existingOrder.total, paymentMethod: "razorpay" },
                });
            }
        }

        const now = new Date().toLocaleDateString();
        const order = {
            userId: userObjectId,
            items: attempt.items,
            billing: attempt.billing,
            shipping: attempt.shipping,
            paymentMethod: "razorpay",
            paymentStatus: "paid",
            paymentId: razorpayPaymentId,
            razorpayOrderId,
            orderStatus: "placed",
            subtotal: attempt.amountPaise / 100,
            shippingCharge: 0,
            total: attempt.amountPaise / 100,
            add_At: now,
            createdAt: new Date(),
            updated_At: now,
            paymentAttemptId: attempt._id,
        };

        await ordersCollection.createIndex({ paymentAttemptId: 1 }, { unique: true, sparse: true });
        let savedOrder;
        try {
            const result = await ordersCollection.insertOne(order);
            savedOrder = { ...order, _id: result.insertedId };
        } catch (error) {
            if (error.code !== 11000) throw error;
            savedOrder = await ordersCollection.findOne({ paymentAttemptId: attempt._id, userId: userObjectId });
            if (!savedOrder) throw error;
        }

        await paymentAttempts.updateOne(
            { _id: attempt._id },
            { $set: { status: "completed", orderId: savedOrder._id, paymentId: razorpayPaymentId, completedAt: new Date() } }
        );
        void publishOrderActivity(db, savedOrder, "order.placed", { eventKey: "placed" });
        void publishOrderActivity(db, savedOrder, "payment.succeeded", { eventKey: "payment-succeeded" });
        await clearPaymentAttemptCart(db, attempt, now);

        return res.status(200).send({
            success: true,
            message: "Payment verified successfully",
            data: { orderId: savedOrder._id, total: savedOrder.total, paymentMethod: "razorpay" },
        });
    } catch (error) {
        if (error.code === "RAZORPAY_NOT_CONFIGURED") {
            return res.status(503).send({
                success: false,
                message: "Razorpay is not configured. Add the Razorpay server keys and restart the backend.",
            });
        }

        console.error("Failed to verify Razorpay payment:", {
            statusCode: error.statusCode || error.status || null,
            code: error.code || error.error?.code || null,
        });
        if (error.isRazorpayError) {
            return res.status(502).send({ success: false, message: getRazorpayFailureMessage(error) });
        }
        return res.status(500).send({ success: false, message: "Unable to verify payment" });
    }
};

const ProcessRazorpayWebhook = async (req, res) => {
    try {
        const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim();
        const signature = req.headers["x-razorpay-signature"];
        if (!webhookSecret) {
            return res.status(503).send({ success: false, message: "Razorpay webhook is not configured" });
        }
        if (!Buffer.isBuffer(req.rawBody) || typeof signature !== "string") {
            return res.status(400).send({ success: false, message: "Webhook signature is required" });
        }
        const expected = crypto.createHmac("sha256", webhookSecret).update(req.rawBody).digest();
        let received;
        try {
            received = Buffer.from(signature, "hex");
        } catch {
            return res.status(400).send({ success: false, message: "Invalid webhook signature" });
        }
        if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
            return res.status(400).send({ success: false, message: "Invalid webhook signature" });
        }

        const event = req.body?.event;
        const entity = req.body?.payload?.payment?.entity;
        const refund = req.body?.payload?.refund?.entity;
        const db = await ConnectDb();

        if (event === "payment.captured" && entity?.order_id && entity?.id) {
            const attempts = db.collection("PaymentAttempts");
            const attempt = await attempts.findOne({ razorpayOrderId: entity.order_id });
            if (!attempt || entity.amount !== attempt.amountPaise || entity.currency !== attempt.currency) {
                console.error("Razorpay webhook payment did not match a payment attempt");
                return res.status(200).send({ received: true });
            }

            const orders = db.collection("Orders");
            await orders.createIndex({ paymentAttemptId: 1 }, { unique: true, sparse: true });
            const now = new Date().toLocaleDateString();
            let order = await orders.findOne({ paymentAttemptId: attempt._id });
            if (!order) {
                const newOrder = {
                    userId: attempt.userId,
                    items: attempt.items,
                    billing: attempt.billing,
                    shipping: attempt.shipping,
                    paymentMethod: "razorpay",
                    paymentStatus: "paid",
                    paymentId: entity.id,
                    razorpayOrderId: entity.order_id,
                    orderStatus: "placed",
                    subtotal: attempt.amountPaise / 100,
                    shippingCharge: 0,
                    total: attempt.amountPaise / 100,
                    add_At: now,
                    createdAt: new Date(),
                    updated_At: now,
                    paymentAttemptId: attempt._id,
                };
                try {
                    const inserted = await orders.insertOne(newOrder);
                    order = { ...newOrder, _id: inserted.insertedId };
                } catch (error) {
                    if (error.code !== 11000) throw error;
                    order = await orders.findOne({ paymentAttemptId: attempt._id });
                }
            }
            await attempts.updateOne(
                { _id: attempt._id },
                { $set: { status: "completed", orderId: order._id, paymentId: entity.id, completedAt: new Date() } }
            );
            await clearPaymentAttemptCart(db, attempt, now);
            void publishOrderActivity(db, order, "order.placed", { eventKey: "placed" });
            void publishOrderActivity(db, order, "payment.succeeded", { eventKey: "payment-succeeded" });
        } else if (event === "payment.failed" && entity?.order_id) {
            const attempt = await db.collection("PaymentAttempts").findOne(
                { razorpayOrderId: entity.order_id },
                { projection: { _id: 1, userId: 1 } },
            );
            const result = await db.collection("PaymentAttempts").updateOne(
                { razorpayOrderId: entity.order_id, status: "created" },
                { $set: { status: "failed", failureReason: entity.error_description || "Payment failed", updatedAt: new Date() } }
            );
            if (attempt && result.modifiedCount) {
                void publishActivity({
                    db,
                    type: "payment.failed",
                    sourceType: "payment_attempt",
                    sourceId: attempt._id,
                    userId: attempt.userId,
                    eventKey: "failed",
                });
            }
        } else if (event === "refund.processed" && refund?.payment_id) {
            const returnRequests = db.collection("ReturnRequests");
            let returnRequest = null;
            if (refund.id) {
                returnRequest = await returnRequests.findOne({ providerRefundId: refund.id });
            }
            if (!returnRequest && ObjectId.isValid(String(refund.notes?.returnRequestId || ""))) {
                returnRequest = await returnRequests.findOne({
                    _id: new ObjectId(String(refund.notes.returnRequestId)),
                    status: "processing",
                });
            }
            if (returnRequest) {
                const linkedOrder = await db.collection("Orders").findOne({
                    _id: returnRequest.orderId,
                    paymentId: refund.payment_id,
                }, { projection: { _id: 1 } });
                if (!linkedOrder || !Number.isFinite(Number(refund.amount)) || Number(refund.amount) <= 0) {
                    console.error("Razorpay refund event did not match its return request");
                    return res.status(200).send({ received: true });
                }
                const requestResult = await returnRequests.updateOne(
                    { _id: returnRequest._id, status: "processing" },
                    {
                        $set: {
                            status: "processed",
                            providerRefundId: refund.id,
                            providerRefundStatus: refund.status,
                            processedAt: new Date(),
                            processedAmount: Number(refund.amount) / 100,
                            refundAmountMismatch: Math.round(Number(refund.amount)) !== Math.round(Number(returnRequest.amount) * 100),
                            updatedAt: new Date(),
                        },
                        $unset: { activeItemKey: "" },
                    },
                );
                if (requestResult.modifiedCount || returnRequest.status === "processed") {
                    const amount = Number(refund.amount) / 100;
                    const previousRefundedAmount = {
                        $ifNull: [
                            "$refundedAmount",
                            {
                                $cond: [
                                    { $eq: ["$refund.status", "processed"] },
                                    { $ifNull: ["$refund.amount", 0] },
                                    0,
                                ],
                            },
                        ],
                    };
                    const orderResult = await db.collection("Orders").updateOne(
                        {
                            _id: returnRequest.orderId,
                            paymentId: refund.payment_id,
                            processedRefundIds: { $ne: refund.id },
                        },
                        [{
                            $set: {
                                processedRefundIds: {
                                    $setUnion: [{ $ifNull: ["$processedRefundIds", []] }, [refund.id]],
                                },
                                refundedAmount: { $add: [previousRefundedAmount, amount] },
                                paymentStatus: {
                                    $cond: [
                                        { $gte: [{ $add: [previousRefundedAmount, amount] }, "$total"] },
                                        "refunded",
                                        "partially_refunded",
                                    ],
                                },
                                updated_At: new Date().toLocaleDateString(),
                            },
                        }],
                    );
                    const matchingOrder = await db.collection("Orders").findOne(
                        { _id: returnRequest.orderId },
                        { projection: { _id: 1, userId: 1, items: 1 } },
                    );
                    if (matchingOrder && orderResult.matchedCount) {
                        void publishOrderActivity(db, matchingOrder, "refund.completed", {
                            eventKey: `refund:${refund.id || refund.payment_id}`,
                        });
                    }
                }
                return res.status(200).send({ received: true });
            }
            const matchingOrder = await db.collection("Orders").findOne(
                { paymentId: refund.payment_id },
                { projection: { _id: 1, userId: 1, items: 1, total: 1 } }
            );
            const result = await db.collection("Orders").updateOne(
                { paymentId: refund.payment_id },
                {
                    $set: {
                        paymentStatus: matchingOrder && Number(refund.amount) < Math.round(Number(matchingOrder.total) * 100)
                            ? "partially_refunded"
                            : "refunded",
                        "refund.id": refund.id,
                        "refund.status": refund.status,
                        "refund.amount": Number(refund.amount) / 100,
                        "refund.processedAt": new Date(),
                        updated_At: new Date().toLocaleDateString(),
                    },
                }
            );
            if (matchingOrder && result.matchedCount) {
                void publishOrderActivity(db, matchingOrder, "refund.completed", {
                    eventKey: `refund:${refund.id || refund.payment_id}`,
                });
            }
        } else if (event === "refund.failed" && refund?.payment_id) {
            const returnRequests = db.collection("ReturnRequests");
            let returnRequest = null;
            if (refund.id) returnRequest = await returnRequests.findOne({ providerRefundId: refund.id, status: "processing" });
            if (!returnRequest && ObjectId.isValid(String(refund.notes?.returnRequestId || ""))) {
                returnRequest = await returnRequests.findOne({
                    _id: new ObjectId(String(refund.notes.returnRequestId)),
                    status: "processing",
                });
            }
            if (returnRequest) {
                const linkedOrder = await db.collection("Orders").findOne({
                    _id: returnRequest.orderId,
                    paymentId: refund.payment_id,
                }, { projection: { _id: 1 } });
                if (!linkedOrder) {
                    console.error("Razorpay failed-refund event did not match its return request");
                    return res.status(200).send({ received: true });
                }
                await returnRequests.updateOne(
                    { _id: returnRequest._id, status: "processing" },
                    {
                        $set: {
                            status: "failed",
                            providerRefundId: refund.id,
                            providerRefundStatus: "failed",
                            refundFailureCode: refund.error_code || "REFUND_FAILED",
                            refundFailedAt: new Date(),
                            updatedAt: new Date(),
                        },
                    },
                );
                void publishActivity({
                    db,
                    type: "refund.failed",
                    sourceType: "return_request",
                    sourceId: returnRequest._id,
                    userId: returnRequest.userId,
                    sellerIds: returnRequest.sellerIds || [],
                    admin: true,
                    eventKey: `refund-failed:${refund.id || returnRequest._id}`,
                });
                return res.status(200).send({ received: true });
            }
            const failedOrder = await db.collection("Orders").findOne(
                { paymentId: refund.payment_id },
                { projection: { _id: 1, userId: 1, items: 1 } },
            );
            const result = await db.collection("Orders").updateOne(
                { paymentId: refund.payment_id },
                {
                    $set: {
                        "refund.id": refund.id,
                        "refund.status": "failed",
                        "refund.failureCode": refund.error_code || "REFUND_FAILED",
                        "refund.failedAt": new Date(),
                    },
                }
            );
            if (failedOrder && result.matchedCount) {
                void publishOrderActivity(db, failedOrder, "refund.failed", {
                    eventKey: `refund-failed:${refund.id || refund.payment_id}`,
                });
            }
        }

        return res.status(200).send({ received: true });
    } catch (error) {
        console.error("Failed to process Razorpay webhook:", {
            statusCode: error.statusCode || error.status || null,
            code: error.code || null,
        });
        return res.status(500).send({ success: false, message: "Unable to process webhook" });
    }
};

const RefundOrder = async (req, res) => {
    try {
        const { orderId } = req.params;
        const reason = String(req.body.reason || "").trim().slice(0, 500);
        if (!ObjectId.isValid(orderId)) return res.status(400).send({ success: false, message: "Valid order ID is required" });

        const db = await ConnectDb();
        const orders = db.collection("Orders");
        const order = await orders.findOne({ _id: new ObjectId(orderId) });
        if (!order) return res.status(404).send({ success: false, message: "Order not found" });
        if (order.paymentMethod !== "razorpay" || order.paymentStatus !== "paid" || !order.paymentId) {
            return res.status(400).send({ success: false, message: "Only successfully paid Razorpay orders can be refunded" });
        }
        if (order.refund && ["processing", "pending", "processed", "unknown"].includes(order.refund.status)) {
            return res.status(409).send({ success: false, message: "A refund is already in progress or completed" });
        }
        const razorpay = getRazorpayClient();

        const locked = await orders.findOneAndUpdate(
            {
                _id: order._id,
                paymentStatus: "paid",
                "refund.status": { $nin: ["processing", "pending", "processed", "unknown"] },
            },
            { $set: { refund: { status: "processing", reason, requestedAt: new Date() } } },
            { returnDocument: "after" }
        );
        if (!locked) return res.status(409).send({ success: false, message: "A refund is already being processed" });

        let refund;
        try {
            refund = await razorpay.payments.refund(order.paymentId, {
                amount: Math.round(Number(order.total) * 100),
                notes: { orderId: String(order._id), reason },
            });
        } catch (error) {
            error.isRazorpayError = true;
            const statusCode = Number(error.statusCode || error.status);
            await orders.updateOne(
                { _id: order._id, "refund.status": "processing" },
                {
                    $set: {
                        "refund.status": statusCode >= 400 && statusCode < 500 ? "failed" : "unknown",
                        "refund.failureCode": error.code || "REFUND_FAILED",
                    },
                }
            );
            throw error;
        }

        await orders.updateOne(
            { _id: order._id, "refund.status": { $in: ["processing", "pending"] } },
            { $set: { refund: { id: refund.id, status: refund.status, reason, amount: Number(refund.amount) / 100, requestedAt: new Date() } } }
        );
        void publishOrderActivity(db, order, "refund.initiated", { eventKey: `refund:${refund.id || order._id}` });
        return res.status(200).send({ success: true, message: "Refund submitted to Razorpay", data: refund });
    } catch (error) {
        if (error.code === "RAZORPAY_NOT_CONFIGURED") {
            return res.status(503).send({ success: false, message: "Razorpay is not configured" });
        }
        console.error("Failed to refund Razorpay order:", {
            statusCode: error.statusCode || error.status || null,
            code: error.code || error.error?.code || null,
        });
        if (error.isRazorpayError) {
            return res.status(502).send({ success: false, message: getRazorpayFailureMessage(error) });
        }
        return res.status(500).send({ success: false, message: "Unable to process refund" });
    }
};

module.exports = {
    CreateRazorpayOrder,
    VerifyRazorpayPayment,
    ProcessRazorpayWebhook,
    RefundOrder,
    getRazorpayClient,
};
