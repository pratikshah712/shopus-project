const express = require("express");
const { Authenticate, Authorize } = require("../middleware/auth.middleware");
const { GetAdminReports } = require("../controller/reports.controller");
const {
    GetSalesSummary,
    GetDailySales,
    GetMonthlySales,
    GetCustomSales,
    DownloadDailySales,
    DownloadMonthlySales,
    DownloadCustomSales,
    SendSalesReport,
    GetSalesReportHistory,
} = require("../controller/salesReports.controller");
const {
    GetSellerApplications,
    UpdateSellerApplication,
} = require("../controller/sellerApplications.controller");
const {
    GetPendingProducts,
    UpdateProductModeration,
} = require("../controller/products.controller");

const router = express.Router();
router.use("/reports/sales", Authenticate, Authorize("Admin"));
router.get("/reports/sales/summary", GetSalesSummary);
router.get("/reports/sales/daily", GetDailySales);
router.get("/reports/sales/monthly", GetMonthlySales);
router.get("/reports/sales/custom", GetCustomSales);
router.get("/reports/sales/download/daily", DownloadDailySales);
router.get("/reports/sales/download/monthly", DownloadMonthlySales);
router.get("/reports/sales/download/custom", DownloadCustomSales);
router.post("/reports/sales/email", SendSalesReport);
router.get("/reports/sales/history", GetSalesReportHistory);
router.get("/reports", Authenticate, Authorize("Admin"), GetAdminReports);
router.get("/seller-applications", Authenticate, Authorize("Admin"), GetSellerApplications);
router.patch("/seller-applications/:userId", Authenticate, Authorize("Admin"), UpdateSellerApplication);
router.get("/products/moderation", Authenticate, Authorize("Admin"), GetPendingProducts);
router.patch("/products/:productId/moderation", Authenticate, Authorize("Admin"), UpdateProductModeration);
module.exports = router;
