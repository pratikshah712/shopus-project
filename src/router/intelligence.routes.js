const express = require("express");
const { Authenticate } = require("../middleware/auth.middleware");
const { loadChatAccount } = require("../middleware/chatAccount.middleware");
const { chatRateLimit } = require("../middleware/chatRateLimit.middleware");
const {
    GetDashboard,
    GetNotifications,
    GetActivity,
    GetUnreadCount,
    MarkNotificationRead,
    MarkAllNotificationsRead,
    AskIntelligence,
} = require("../controller/intelligence.controller");

const router = express.Router();
router.use(Authenticate, loadChatAccount);
router.get("/dashboard", GetDashboard);
router.get("/notifications", GetNotifications);
router.get("/activity", GetActivity);
router.get("/notifications/unread-count", GetUnreadCount);
router.patch("/notifications/read-all", MarkAllNotificationsRead);
router.patch("/notifications/:notificationId/read", MarkNotificationRead);
router.post("/ask", chatRateLimit, AskIntelligence);

module.exports = router;
