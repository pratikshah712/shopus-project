const express = require("express");
const { Authenticate, Authorize } = require("../middleware/auth.middleware");
const {
    GetProductReviews,
    CreateProductReview,
    GetAdminReviews,
    ModerateProductReview,
} = require("../controller/reviews.controller");

const router = express.Router();
router.get("/product/:productId", GetProductReviews);
router.post("/product/:productId", Authenticate, Authorize("User"), CreateProductReview);
router.get("/admin", Authenticate, Authorize("Admin"), GetAdminReviews);
router.patch("/admin/:reviewId", Authenticate, Authorize("Admin"), ModerateProductReview);
module.exports = router;
