const { ConnectDb } = require("../config/connectDb");
const {
    parseAnalyticsPeriod,
    getDashboardData,
} = require("../services/intelligenceService");
const {
    getAccountActivity,
    getAccountNotifications,
    getUnreadCount,
    markAllNotificationsRead,
    markNotificationRead,
} = require("../services/notificationService");
const { askIntelligenceQuestion } = require("../services/aiIntelligenceService");

const publicNotification = ({ _id, type, title, message, createdAt, readAt }) => ({
    id: String(_id),
    type,
    title,
    message,
    createdAt,
    readAt,
});

const parsePagination = (query) => {
    if (Object.keys(query).some((key) => !["page", "limit"].includes(key))) {
        throw new Error("Only page and limit are accepted.");
    }
    const page = query.page === undefined ? 1 : Number(query.page);
    const limit = query.limit === undefined ? 20 : Number(query.limit);
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new Error("Page must be a positive integer and limit must be from 1 to 50.");
    }
    return { page, limit };
};

const parsePeriod = (query, res) => {
    try {
        return parseAnalyticsPeriod(query);
    } catch (error) {
        res.status(400).send({ success: false, message: error.message });
        return null;
    }
};

const GetDashboard = async (req, res) => {
    const period = parsePeriod(req.query, res);
    if (!period) return;
    try {
        const dashboard = await getDashboardData(req.chatAccount, period);
        return res.status(200).send({ success: true, data: dashboard });
    } catch (error) {
        if (error.statusCode) {
            return res.status(error.statusCode).send({ success: false, message: error.message });
        }
        console.error("Intelligence dashboard request failed:", error.name || "Error");
        return res.status(503).send({ success: false, message: "Dashboard data is temporarily unavailable." });
    }
};

const GetNotifications = async (req, res) => {
    let pagination;
    try {
        pagination = parsePagination(req.query);
    } catch (error) {
        return res.status(400).send({ success: false, message: error.message });
    }
    try {
        const result = await getAccountNotifications(await ConnectDb(), req.chatAccount.id, pagination);
        return res.status(200).send({
            success: true,
            data: result.notifications.map(publicNotification),
            pagination: result.pagination,
            unreadCount: result.unreadCount,
        });
    } catch (error) {
        console.error("Notification history request failed:", error.name || "Error");
        return res.status(503).send({ success: false, message: "Notifications are temporarily unavailable." });
    }
};

const GetActivity = async (req, res) => {
    let pagination;
    try {
        pagination = parsePagination(req.query);
    } catch (error) {
        return res.status(400).send({ success: false, message: error.message });
    }
    try {
        const result = await getAccountActivity(await ConnectDb(), req.chatAccount.id, pagination);
        return res.status(200).send({
            success: true,
            data: result.activities.map(publicNotification),
            pagination: result.pagination,
        });
    } catch (error) {
        console.error("Activity history request failed:", error.name || "Error");
        return res.status(503).send({ success: false, message: "Activity is temporarily unavailable." });
    }
};

const GetUnreadCount = async (req, res) => {
    try {
        const count = await getUnreadCount(await ConnectDb(), req.chatAccount.id);
        return res.status(200).send({ success: true, data: { count } });
    } catch (error) {
        console.error("Unread notification count request failed:", error.name || "Error");
        return res.status(503).send({ success: false, message: "Unread count is temporarily unavailable." });
    }
};

const MarkNotificationRead = async (req, res) => {
    const notificationId = req.params.notificationId;
    if (!/^[a-f0-9]{64}$/i.test(notificationId)) {
        return res.status(400).send({ success: false, message: "Notification id is invalid." });
    }
    try {
        const db = await ConnectDb();
        const collection = db.collection("Notifications");
        const result = await markNotificationRead(db, req.chatAccount.id, notificationId);
        if (!result.matchedCount) {
            const existing = await collection.findOne(
                { _id: notificationId, recipientId: String(req.chatAccount.id) },
                { projection: { _id: 1 } },
            );
            if (!existing) return res.status(404).send({ success: false, message: "Notification not found." });
        }
        const unreadCount = await getUnreadCount(db, req.chatAccount.id);
        return res.status(200).send({ success: true, data: { unreadCount } });
    } catch (error) {
        console.error("Mark notification read failed:", error.name || "Error");
        return res.status(503).send({ success: false, message: "Notification could not be updated." });
    }
};

const MarkAllNotificationsRead = async (req, res) => {
    try {
        const db = await ConnectDb();
        const result = await markAllNotificationsRead(db, req.chatAccount.id);
        return res.status(200).send({ success: true, data: { modifiedCount: result.modifiedCount, unreadCount: 0 } });
    } catch (error) {
        console.error("Mark all notifications read failed:", error.name || "Error");
        return res.status(503).send({ success: false, message: "Notifications could not be updated." });
    }
};

const AskIntelligence = async (req, res) => {
    const body = req.body;
    const acceptedKeys = ["question", "history", "period", "startDate", "endDate"];
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => !acceptedKeys.includes(key))) {
        return res.status(400).send({ success: false, message: "Request contains unsupported fields." });
    }
    const periodQuery = {};
    for (const key of ["period", "startDate", "endDate"]) {
        if (body[key] !== undefined) periodQuery[key] = body[key];
    }
    const period = parsePeriod(periodQuery, res);
    if (!period) return;
    try {
        const result = await askIntelligenceQuestion({
            account: req.chatAccount,
            question: body.question,
            history: body.history,
            period,
        });
        return res.status(200).send({ success: true, data: result });
    } catch (error) {
        if (error.statusCode) {
            return res.status(error.statusCode).send({ success: false, message: error.message });
        }
        console.error("Intelligence assistant request failed:", error.name || "Error");
        return res.status(503).send({ success: false, message: "The intelligence assistant is temporarily unavailable." });
    }
};

module.exports = {
    GetDashboard,
    GetNotifications,
    GetActivity,
    GetUnreadCount,
    MarkNotificationRead,
    MarkAllNotificationsRead,
    AskIntelligence,
};
