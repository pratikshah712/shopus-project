const express = require("express");
const { Authenticate, Authorize } = require("../middleware/auth.middleware");
const {
    GetUserTickets,
    CreateSupportTicket,
    AddTicketReply,
    GetAdminTickets,
    GetSellerTickets,
    UpdateAdminTicket,
    UpdateSellerTicket,
} = require("../controller/supportTickets.controller");

let router = express.Router();

router.get("/", Authenticate, Authorize("User"), GetUserTickets);
router.post("/", Authenticate, Authorize("User"), CreateSupportTicket);
router.post("/:ticketId/replies", Authenticate, Authorize("User", "Seller", "Admin"), AddTicketReply);
router.get("/seller", Authenticate, Authorize("Seller"), GetSellerTickets);
router.patch("/seller/:ticketId", Authenticate, Authorize("Seller"), UpdateSellerTicket);
router.get("/admin", Authenticate, Authorize("Admin"), GetAdminTickets);
router.patch("/admin/:ticketId", Authenticate, Authorize("Admin"), UpdateAdminTicket);

module.exports = router;
