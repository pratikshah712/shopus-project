const { createHash } = require("node:crypto");
const { ObjectId } = require("mongodb");
const { emitAccountNotification, emitUnreadCount } = require("./socketService");

const COLLECTION = "Notifications";
let indexesPromise;

const ensureNotificationIndexes = (collection) => {
    if (!indexesPromise) {
        indexesPromise = Promise.all([
            collection.createIndex({ recipientId: 1, createdAt: -1 }, { name: "recipient_created_at" }),
            collection.createIndex({ recipientId: 1, readAt: 1, createdAt: -1 }, { name: "recipient_unread_created_at" }),
        ]).catch((error) => {
            indexesPromise = undefined;
            throw error;
        });
    }
    return indexesPromise;
};

const getEventCopy = (type, role, status) => {
    const statusText = {
        placed: "placed",
        processing: "processing",
        shipped: "shipped",
        delivered: "delivered",
        cancelled: "cancelled",
        open: "opened",
        in_progress: "updated",
        resolved: "resolved",
        closed: "closed",
    }[status];

    const messages = {
        "user.registered": {
            admin: ["New customer", "A new customer account was created."],
            user: ["Welcome to ShopUs", "Your ShopUs account is ready."],
        },
        "seller.registered": ["New seller", "A seller account was registered."],
        "order.placed": {
            admin: ["New order", "A new order was placed."],
            seller: ["New order", "An order includes one or more of your products."],
            user: ["Order confirmed", "Your order was placed successfully."],
        },
        "payment.succeeded": {
            admin: ["Payment received", "A customer payment was confirmed."],
            seller: ["Payment received", "Payment for an order containing your products was confirmed."],
            user: ["Payment confirmed", "Your payment was confirmed."],
        },
        "payment.failed": {
            admin: ["Payment failed", "A payment attempt was unsuccessful."],
            user: ["Payment not completed", "Your payment could not be completed. You can try again from your orders."],
        },
        "order.status_changed": {
            admin: ["Order status updated", `An order is now ${statusText || "updated"}.`],
            seller: ["Order status updated", `An order containing your products is now ${statusText || "updated"}.`],
            user: ["Order update", `Your order is now ${statusText || "updated"}.`],
        },
        "support.created": {
            admin: ["New support ticket", "A customer created a support ticket."],
            seller: ["Product support ticket", "A customer opened a ticket about one of your products."],
            user: ["Support ticket created", "Your support ticket was created successfully."],
        },
        "support.updated": {
            admin: ["Support ticket updated", "A support ticket was updated."],
            seller: ["Support ticket updated", "A product support ticket was updated."],
            user: ["Support ticket update", `Your support ticket was ${statusText || "updated"}.`],
        },
        "product.added": ["Product added", "A product was added to the catalog."],
        "product.stock_updated": ["Stock updated", "Inventory for one of your products changed."],
        "product.low_stock": ["Low stock alert", "One of your products has five or fewer units remaining."],
        "refund.initiated": {
            admin: ["Refund initiated", "A refund was submitted for processing."],
            seller: ["Refund initiated", "A refund was submitted for an order containing your products."],
            user: ["Refund initiated", "A refund for your order is being processed."],
        },
        "refund.completed": {
            admin: ["Refund completed", "A payment refund was completed."],
            seller: ["Refund completed", "A refund was completed for an order containing your products."],
            user: ["Refund completed", "Your order refund was completed."],
        },
        "refund.failed": {
            admin: ["Refund failed", "A payment refund could not be completed."],
            seller: ["Refund failed", "A refund could not be completed for an order containing your products."],
            user: ["Refund update", "Your order refund could not be completed. Please contact support."],
        },
    };

    const copy = messages[type];
    if (Array.isArray(copy)) return copy;
    return copy?.[role] || ["ShopUs update", "There is a new update for your account."];
};

const getAdmins = async (db) => db.collection("users")
    .find({ role: "Admin" }, { projection: { _id: 1 } })
    .toArray();

const getOrderSellerIds = async (db, order) => {
    const productIds = [...new Set((order.items || [])
        .map((item) => item.productId)
        .filter((id) => id && ObjectId.isValid(String(id)))
        .map(String))];
    if (!productIds.length) return [];

    const products = await db.collection("Products").find(
        { _id: { $in: productIds.map((id) => new ObjectId(id)) } },
        { projection: { sellerId: 1, ownerId: 1 } },
    ).toArray();
    return [...new Set(products
        .map((product) => product.sellerId || product.ownerId)
        .filter((id) => id && ObjectId.isValid(String(id)))
        .map(String))];
};

const createNotification = async (db, recipient, { type, sourceType, sourceId, eventKey, status }) => {
    const collection = db.collection(COLLECTION);
    await ensureNotificationIndexes(collection);
    const recipientId = String(recipient.id);
    const stableEventKey = `${eventKey || type}:${sourceType}:${sourceId}`;
    const id = createHash("sha256").update(`${stableEventKey}:${recipientId}`).digest("hex");
    const [title, message] = getEventCopy(type, recipient.role, status);
    const createdAt = new Date();
    const notification = {
        _id: id,
        recipientId,
        recipientRole: recipient.role,
        type,
        title,
        message,
        sourceType,
        sourceId: String(sourceId),
        createdAt,
        readAt: null,
    };
    const result = await collection.updateOne(
        { _id: id },
        { $setOnInsert: notification },
        { upsert: true },
    );
    if (!result.upsertedCount) return false;

    const unreadCount = await collection.countDocuments({ recipientId, readAt: null });
    emitAccountNotification({ id: recipientId, role: recipient.role }, notification, unreadCount);
    return true;
};

const publishActivity = async ({
    db,
    type,
    sourceType,
    sourceId,
    userId,
    sellerIds = [],
    admin = true,
    eventKey,
    status,
}) => {
    try {
        const recipients = [];
        if (admin) {
            const admins = await getAdmins(db);
            recipients.push(...admins.map(({ _id }) => ({ id: _id, role: "admin" })));
        }
        if (userId && ObjectId.isValid(String(userId))) {
            recipients.push({ id: new ObjectId(String(userId)), role: "user" });
        }
        for (const sellerId of sellerIds) {
            if (sellerId && ObjectId.isValid(String(sellerId))) {
                recipients.push({ id: new ObjectId(String(sellerId)), role: "seller" });
            }
        }

        const uniqueRecipients = new Map(
            recipients.map((recipient) => [`${recipient.role}:${String(recipient.id)}`, recipient]),
        );
        await Promise.all([...uniqueRecipients.values()].map((recipient) => createNotification(db, recipient, {
            type,
            sourceType,
            sourceId,
            eventKey,
            status,
        })));
    } catch (error) {
        console.error("Unable to persist or emit activity notification:", {
            type,
            code: error.code || error.name || "Error",
        });
    }
};

const publishOrderActivity = async (db, order, type, options = {}) => {
    try {
        const sellerIds = await getOrderSellerIds(db, order);
        await publishActivity({
            db,
            type,
            sourceType: "order",
            sourceId: order._id,
            userId: order.userId,
            sellerIds,
            eventKey: options.eventKey,
            status: options.status,
        });
    } catch (error) {
        console.error("Unable to resolve order notification recipients:", {
            type,
            code: error.code || error.name || "Error",
        });
    }
};

const publishProductActivity = async (db, product, type, options = {}) => {
    const sellerId = product.sellerId || product.ownerId;
    await publishActivity({
        db,
        type,
        sourceType: "product",
        sourceId: product._id,
        sellerIds: sellerId ? [sellerId] : [],
        eventKey: options.eventKey,
        status: options.status,
    });
};

const publishSupportActivity = async (db, ticket, type, options = {}) => {
    try {
        await publishActivity({
            db,
            type,
            sourceType: "support_ticket",
            sourceId: ticket._id,
            userId: ticket.userId,
            sellerIds: ticket.sellerId ? [ticket.sellerId] : [],
            eventKey: options.eventKey,
            status: options.status,
        });
    } catch (error) {
        console.error("Unable to resolve support notification recipients:", {
            type,
            code: error.code || error.name || "Error",
        });
    }
};

const getAccountNotifications = async (db, accountId, { page, limit }) => {
    const collection = db.collection(COLLECTION);
    await ensureNotificationIndexes(collection);
    const recipientId = String(accountId);
    const filter = { recipientId };
    const [notifications, total, unreadCount] = await Promise.all([
        collection.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
        collection.countDocuments(filter),
        collection.countDocuments({ recipientId, readAt: null }),
    ]);
    return {
        notifications,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        unreadCount,
    };
};

const getAccountActivity = async (db, accountId, { page, limit }) => {
    const collection = db.collection(COLLECTION);
    await ensureNotificationIndexes(collection);
    const filter = { recipientId: String(accountId) };
    const [activities, total] = await Promise.all([
        collection.find(filter, {
            projection: { type: 1, title: 1, message: 1, createdAt: 1, readAt: 1 },
        }).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
        collection.countDocuments(filter),
    ]);
    return { activities, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

const markNotificationRead = async (db, accountId, notificationId) => {
    const collection = db.collection(COLLECTION);
    await ensureNotificationIndexes(collection);
    const result = await collection.updateOne(
        { _id: notificationId, recipientId: String(accountId), readAt: null },
        { $set: { readAt: new Date() } },
    );
    if (result.matchedCount) {
        const unreadCount = await collection.countDocuments({ recipientId: String(accountId), readAt: null });
        emitUnreadCount({ id: String(accountId) }, unreadCount);
    }
    return result;
};

const markAllNotificationsRead = async (db, accountId) => {
    const collection = db.collection(COLLECTION);
    await ensureNotificationIndexes(collection);
    const result = await collection.updateMany(
        { recipientId: String(accountId), readAt: null },
        { $set: { readAt: new Date() } },
    );
    emitUnreadCount({ id: String(accountId) }, 0);
    return result;
};

const getUnreadCount = async (db, accountId) => {
    const collection = db.collection(COLLECTION);
    await ensureNotificationIndexes(collection);
    return collection.countDocuments({ recipientId: String(accountId), readAt: null });
};

module.exports = {
    COLLECTION,
    publishActivity,
    publishOrderActivity,
    publishProductActivity,
    publishSupportActivity,
    getAccountNotifications,
    getAccountActivity,
    markNotificationRead,
    markAllNotificationsRead,
    getUnreadCount,
};
