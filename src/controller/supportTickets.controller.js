const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");
const { publishSupportActivity } = require("../services/notificationService");

const STATUSES = ["open", "in_progress", "resolved", "closed"];
const PRIORITIES = ["low", "normal", "high", "urgent"];
const PAGE_SIZE_DEFAULT = 10;
const PAGE_SIZE_MAX = 100;

const getUserObjectId = (req) => {
    const userId = req.user?._id || req.user?.id;
    return userId && ObjectId.isValid(String(userId)) ? new ObjectId(String(userId)) : null;
};

const getPagination = (query) => {
    const requestedPage = Number.parseInt(query.page, 10);
    const requestedLimit = Number.parseInt(query.limit, 10);

    return {
        page: Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1,
        limit: Number.isInteger(requestedLimit) && requestedLimit > 0
            ? Math.min(requestedLimit, PAGE_SIZE_MAX)
            : PAGE_SIZE_DEFAULT,
    };
};

const getStatusFilter = (status) => {
    if (!status) return null;
    return STATUSES.includes(status) ? status : undefined;
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const sellerOwnsTicket = async (db, ticket, sellerId) => {
    if (ticket.sellerId && String(ticket.sellerId) === String(sellerId)) {
        return true;
    }
    if (!ticket.productId) {
        return false;
    }
    const product = await db.collection("Products").findOne({
        _id: ticket.productId,
        $or: [{ sellerId }, { ownerId: sellerId }],
    }, { projection: { _id: 1 } });
    return Boolean(product);
};

const getAdminOrSellerTickets = async (req, res, role) => {
    const db = await ConnectDb();
    const { page, limit } = getPagination(req.query);
    const filter = {};
    const status = getStatusFilter(req.query.status);
    const priority = req.query.priority;

    if (status === undefined) {
        return res.status(400).send({ success: false, message: "Invalid ticket status filter" });
    }
    if (status) filter.status = status;
    if (priority) {
        if (!PRIORITIES.includes(priority)) {
            return res.status(400).send({ success: false, message: "Invalid ticket priority filter" });
        }
        filter.priority = priority;
    }

    if (typeof req.query.search === "string" && req.query.search.trim()) {
        const search = escapeRegex(req.query.search.trim().slice(0, 100));
        const searchFilter = { $or: [
            { name: { $regex: search, $options: "i" } },
            { email: { $regex: search, $options: "i" } },
            { subject: { $regex: search, $options: "i" } },
            { description: { $regex: search, $options: "i" } },
        ] };
        filter.$and = [...(filter.$and || []), searchFilter];
    }

    if (role === "Seller") {
        const sellerId = getUserObjectId(req);
        if (!sellerId) {
            return res.status(401).send({ success: false, message: "Please login to view seller tickets" });
        }
        const ownedProducts = await db.collection("Products")
            .find({ $or: [{ sellerId }, { ownerId: sellerId }] }, { projection: { _id: 1 } })
            .toArray();
        const productIds = ownedProducts.map((product) => product._id);
        filter.$and = [
            ...(filter.$and || []),
            { $or: [{ productId: { $in: productIds } }, { sellerId }] },
        ];
    }

    const ticketsCollection = db.collection("SupportTickets");
    const total = await ticketsCollection.countDocuments(filter);
    const tickets = await ticketsCollection.find(filter)
        .sort({ updatedAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray();

    return res.status(200).send({
        success: true,
        message: "Support tickets fetched successfully",
        data: tickets,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
};

const GetUserTickets = async (req, res) => {
    try {
        const userId = getUserObjectId(req);
        if (!userId) {
            return res.status(401).send({ success: false, message: "Please login to view support tickets" });
        }

        const { page, limit } = getPagination(req.query);
        const filter = { userId };
        const status = getStatusFilter(req.query.status);
        if (status === undefined) {
            return res.status(400).send({ success: false, message: "Invalid ticket status filter" });
        }
        if (status) filter.status = status;

        const ticketsCollection = (await ConnectDb()).collection("SupportTickets");
        const total = await ticketsCollection.countDocuments(filter);
        const tickets = await ticketsCollection.find(filter)
            .sort({ updatedAt: -1, _id: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .toArray();

        return res.status(200).send({
            success: true,
            message: "Support tickets fetched successfully",
            data: tickets,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        });
    } catch (error) {
        console.error("Failed to fetch support tickets:", error);
        return res.status(500).send({ success: false, message: "Unable to fetch support tickets" });
    }
};

const CreateSupportTicket = async (req, res) => {
    try {
        const userId = getUserObjectId(req);
        if (!userId) {
            return res.status(401).send({ success: false, message: "Please login to create a support ticket" });
        }

        const name = String(req.user.username || "").trim();
        const email = String(req.user.email || "").trim();
        const phone = String(req.user.phone || "").trim();
        const description = typeof req.body.description === "string" ? req.body.description.trim() : "";
        const subject = typeof req.body.subject === "string" ? req.body.subject.trim() : "";
        const category = typeof req.body.category === "string" ? req.body.category.trim() : "General";

        if (!name || !email || !description || !subject) {
            return res.status(400).send({
                success: false,
                message: "Subject and description are required, and your account must have a name and email",
            });
        }
        if (subject.length > 160 || description.length > 4000 || category.length > 60) {
            return res.status(400).send({ success: false, message: "Ticket fields exceed the allowed length" });
        }

        const db = await ConnectDb();
        let product = null;
        let sellerId = null;
        if (req.body.productId) {
            if (!ObjectId.isValid(String(req.body.productId))) {
                return res.status(400).send({ success: false, message: "Invalid product selection" });
            }
            const productId = new ObjectId(String(req.body.productId));
            const orders = await db.collection("Orders")
                .find({ userId }, { projection: { "items.productId": 1 } })
                .toArray();
            const purchasedProductIds = new Set(
                orders.flatMap((order) => (order.items || []).map((item) => String(item.productId)))
            );
            if (!purchasedProductIds.has(String(productId))) {
                return res.status(403).send({
                    success: false,
                    message: "You can only create a product ticket for an item in your orders",
                });
            }
            product = await db.collection("Products").findOne({ _id: productId });
            if (!product) {
                return res.status(404).send({ success: false, message: "The selected product no longer exists" });
            }
            const productSellerId = product.sellerId || product.ownerId;
            if (productSellerId && ObjectId.isValid(String(productSellerId))) {
                sellerId = new ObjectId(String(productSellerId));
            }
        }

        const now = new Date();
        const ticket = {
            userId,
            name,
            email,
            phone,
            subject,
            category,
            description,
            productId: product?._id || null,
            productName: product?.name || null,
            sellerId,
            status: "open",
            priority: "normal",
            messages: [],
            createdAt: now,
            updatedAt: now,
        };
        const result = await db.collection("SupportTickets").insertOne(ticket);
        void publishSupportActivity(db, { ...ticket, _id: result.insertedId }, "support.created", {
            eventKey: "created",
            status: ticket.status,
        });

        return res.status(201).send({
            success: true,
            message: "Support ticket created successfully",
            data: { ...ticket, _id: result.insertedId },
        });
    } catch (error) {
        console.error("Failed to create support ticket:", error);
        return res.status(500).send({ success: false, message: "Unable to create support ticket" });
    }
};

const AddTicketReply = async (req, res) => {
    try {
        const userId = getUserObjectId(req);
        const { ticketId } = req.params;
        const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
        if (!userId) {
            return res.status(401).send({ success: false, message: "Please login to reply to a ticket" });
        }
        if (!ObjectId.isValid(ticketId)) {
            return res.status(400).send({ success: false, message: "Invalid support ticket" });
        }
        if (!message || message.length > 4000) {
            return res.status(400).send({ success: false, message: "Reply must be between 1 and 4000 characters" });
        }

        const db = await ConnectDb();
        const ticketsCollection = db.collection("SupportTickets");
        const filter = { _id: new ObjectId(ticketId) };
        const role = String(req.user.role || "").toLowerCase();
        if (role === "user") filter.userId = userId;
        if (role === "seller") {
            const ticket = await ticketsCollection.findOne(filter);
            if (!ticket || !(await sellerOwnsTicket(db, ticket, userId))) {
                return res.status(404).send({ success: false, message: "Support ticket not found" });
            }
        }

        const ticket = await ticketsCollection.findOne(filter);
        if (!ticket) {
            return res.status(404).send({ success: false, message: "Support ticket not found" });
        }
        if (role === "user" && ["resolved", "closed"].includes(ticket.status)) {
            return res.status(409).send({ success: false, message: "This ticket is closed to replies" });
        }

        const now = new Date();
        const reply = {
            authorId: userId,
            authorName: String(req.user.username || req.user.email || role),
            authorRole: role,
            message,
            createdAt: now,
        };
        const update = {
            $push: { messages: reply },
            $set: { updatedAt: now },
        };
        if (role === "user" && ticket.status === "open") {
            update.$set.status = "open";
        } else if (role !== "user" && ticket.status === "open") {
            update.$set.status = "in_progress";
        }
        await ticketsCollection.updateOne({ _id: ticket._id }, update);
        const updatedTicket = await ticketsCollection.findOne({ _id: ticket._id });
        void publishSupportActivity(db, updatedTicket, "support.updated", {
            eventKey: `reply:${updatedTicket.updatedAt.getTime()}`,
            status: updatedTicket.status,
        });

        return res.status(200).send({
            success: true,
            message: "Reply added successfully",
            data: updatedTicket,
        });
    } catch (error) {
        console.error("Failed to add support ticket reply:", error);
        return res.status(500).send({ success: false, message: "Unable to add ticket reply" });
    }
};

const UpdateTicketStatus = async (req, res, role) => {
    try {
        const userId = getUserObjectId(req);
        const { ticketId } = req.params;
        const status = req.body.status;
        if (!userId) {
            return res.status(401).send({ success: false, message: "Please login to update a ticket" });
        }
        if (!ObjectId.isValid(ticketId)) {
            return res.status(400).send({ success: false, message: "Invalid support ticket" });
        }
        if (!STATUSES.includes(status)) {
            return res.status(400).send({ success: false, message: "Invalid ticket status" });
        }
        if (req.body.priority !== undefined && (role !== "Admin" || !PRIORITIES.includes(req.body.priority))) {
            return res.status(400).send({ success: false, message: "Invalid ticket priority" });
        }

        const db = await ConnectDb();
        const filter = { _id: new ObjectId(ticketId) };
        if (role === "Seller") {
            const ticket = await db.collection("SupportTickets").findOne(filter);
            if (!ticket || !(await sellerOwnsTicket(db, ticket, userId))) {
                return res.status(404).send({ success: false, message: "Support ticket not found" });
            }
        }
        const now = new Date();
        const update = { $set: { status, updatedAt: now } };
        if (role === "Admin" && req.body.priority !== undefined) {
            update.$set.priority = req.body.priority;
        }
        if (req.body.message !== undefined) {
            const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
            if (!message || message.length > 4000) {
                return res.status(400).send({ success: false, message: "Reply must be between 1 and 4000 characters" });
            }
            const reply = {
                authorId: userId,
                authorName: String(req.user.username || req.user.email || role),
                authorRole: role,
                message,
                createdAt: now,
            };
            update.$push = { messages: reply };
        }
        await db.collection("SupportTickets").updateOne(filter, update);

        const updatedTicket = await db.collection("SupportTickets").findOne(filter);
        if (!updatedTicket) {
            return res.status(404).send({ success: false, message: "Support ticket not found" });
        }
        if (updatedTicket.status !== status || req.body.message !== undefined) {
            void publishSupportActivity(db, updatedTicket, "support.updated", {
                eventKey: `update:${updatedTicket.updatedAt.getTime()}`,
                status: updatedTicket.status,
            });
        }
        return res.status(200).send({
            success: true,
            message: "Support ticket updated successfully",
            data: updatedTicket,
        });
    } catch (error) {
        console.error(`Failed to update ${role.toLowerCase()} support ticket:`, error);
        return res.status(500).send({ success: false, message: "Unable to update support ticket" });
    }
};

const GetAdminTickets = (req, res) => getAdminOrSellerTickets(req, res, "Admin")
    .catch((error) => {
        console.error("Failed to fetch admin support tickets:", error);
        return res.status(500).send({ success: false, message: "Unable to fetch support tickets" });
    });

const GetSellerTickets = (req, res) => getAdminOrSellerTickets(req, res, "Seller")
    .catch((error) => {
        console.error("Failed to fetch seller support tickets:", error);
        return res.status(500).send({ success: false, message: "Unable to fetch support tickets" });
    });

const UpdateAdminTicket = (req, res) => UpdateTicketStatus(req, res, "Admin");
const UpdateSellerTicket = (req, res) => UpdateTicketStatus(req, res, "Seller");

module.exports = {
    GetUserTickets,
    CreateSupportTicket,
    AddTicketReply,
    GetAdminTickets,
    GetSellerTickets,
    UpdateAdminTicket,
    UpdateSellerTicket,
};
