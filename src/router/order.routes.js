let express = require("express");
const {
    PlaceOrder,
    GetOrders,
    GetSingleOrder,
    GetSellerOrders,
    UpdateSellerOrderItemStatus,
    CancelCODOrder,
    GetAdminOrders,
    GetAvailablePaymentMethods,
    UpdateOrderStatus,
} = require("../controller/Order.controller");
const { CreateRazorpayOrder, VerifyRazorpayPayment, RefundOrder } = require("../controller/Razorpay.controller");
const { Authenticate, Authorize, RequireVerifiedEmail } = require("../middleware/auth.middleware");
const {
    GetEligibleReturnOrders,
    CreateReturnRequest,
    GetCustomerReturnRequests,
    CancelCustomerReturnRequest,
    GetSellerReturnRequests,
    GetAdminReturnRequests,
    UpdateAdminReturnRequest,
} = require("../controller/returnRequests.controller");

let router = express.Router();

router.post("/placeOrder", Authenticate, Authorize("User"), RequireVerifiedEmail, PlaceOrder);
router.post("/createPaymentOrder", Authenticate, Authorize("User"), RequireVerifiedEmail, CreateRazorpayOrder);
router.post("/verifyPayment", Authenticate, Authorize("User"), VerifyRazorpayPayment);
router.get("/returns/eligible-orders", Authenticate, Authorize("User"), RequireVerifiedEmail, GetEligibleReturnOrders);
router.post("/returns", Authenticate, Authorize("User"), RequireVerifiedEmail, CreateReturnRequest);
router.get("/returns", Authenticate, Authorize("User"), GetCustomerReturnRequests);
router.patch("/returns/:requestId/cancel", Authenticate, Authorize("User"), CancelCustomerReturnRequest);
router.get("/getOrders", Authenticate, Authorize("User"), GetOrders);
router.get("/getOrder/:orderId", Authenticate, Authorize("User"), GetSingleOrder);
router.patch("/customer/:orderId/cancel", Authenticate, Authorize("User"), CancelCODOrder);
router.get("/seller", Authenticate, Authorize("Seller"), GetSellerOrders);
router.patch("/seller/:orderId/items/:productId/status", Authenticate, Authorize("Seller"), RequireVerifiedEmail, UpdateSellerOrderItemStatus);
router.get("/seller/return-requests", Authenticate, Authorize("Seller"), GetSellerReturnRequests);
router.get("/admin/return-requests", Authenticate, Authorize("Admin"), GetAdminReturnRequests);
router.patch("/admin/return-requests/:id", Authenticate, Authorize("Admin"), UpdateAdminReturnRequest);
router.get("/payment-methods", Authenticate, Authorize("User"), GetAvailablePaymentMethods);
router.get("/admin", Authenticate, Authorize("Admin"), GetAdminOrders);
router.patch("/admin/:orderId", Authenticate, Authorize("Admin"), UpdateOrderStatus);
router.patch("/admin/:orderId/cancel", Authenticate, Authorize("Admin"), CancelCODOrder);
router.post("/admin/:orderId/refund", Authenticate, Authorize("Admin"), RefundOrder);

module.exports = router;
