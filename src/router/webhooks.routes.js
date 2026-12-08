const express = require("express");
const { ProcessRazorpayWebhook } = require("../controller/Razorpay.controller");

const router = express.Router();
router.post("/razorpay", ProcessRazorpayWebhook);
module.exports = router;
