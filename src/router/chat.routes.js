const express = require("express");
const { Authenticate } = require("../middleware/auth.middleware");
const { loadChatAccount } = require("../middleware/chatAccount.middleware");
const { chatRateLimit, chatHistoryRateLimit } = require("../middleware/chatRateLimit.middleware");
const {
    SendChatMessage,
    StreamChatMessage,
    ListChatHistory,
    GetChatConversation,
    DeleteChatConversation,
} = require("../controller/chat.controller");

const router = express.Router();
router.use(Authenticate, loadChatAccount);
router.post("/message", chatRateLimit, SendChatMessage);
router.post("/message/stream", chatRateLimit, StreamChatMessage);
router.get("/history", chatHistoryRateLimit, ListChatHistory);
router.get("/history/:conversationId", chatHistoryRateLimit, GetChatConversation);
router.delete("/history/:conversationId", chatHistoryRateLimit, DeleteChatConversation);

module.exports = router;
