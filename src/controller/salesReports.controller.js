const {
    getDashboardSalesData,
    getDailyPeriod,
    getMonthlyPeriod,
    getPreviousDailyPeriod,
    getPreviousMonthlyPeriod,
    getCustomPeriod,
    getReportBundle,
} = require("../services/salesReportService");
const {
    generateSalesReport,
    getReportHistory,
} = require("../services/salesReportDelivery");

const getPeriodData = async (type, period, res) => {
    const report = await getReportBundle(period, type);
    return res.status(200).send({
        success: true,
        data: {
            reportType: type,
            period: {
                startDate: period.startDate,
                endDate: period.endDate,
                timezone: "Asia/Kolkata",
            },
            ...report,
        },
    });
};

const sendExcel = async (type, period, res) => {
    const { buffer, filename } = await generateSalesReport({ type, period });
    res.set({
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(buffer.length),
        "Cache-Control": "no-store",
    });
    return res.status(200).send(Buffer.from(buffer));
};

const reportError = (res, error, operation) => {
    if (error.statusCode) {
        return res.status(error.statusCode).send({ success: false, message: error.message });
    }
    if (error.message?.includes("YYYY-MM-DD") ||
        error.message?.includes("YYYY-MM format") ||
        error.message?.includes("start date") ||
        error.message?.includes("limited to")) {
        return res.status(400).send({ success: false, message: error.message });
    }
    console.error(`${operation} failed:`, error.code || error.name || "Error");
    return res.status(500).send({ success: false, message: "Unable to process the sales report" });
};

const GetSalesSummary = async (_req, res) => {
    try {
        return res.status(200).send({ success: true, data: await getDashboardSalesData() });
    } catch (error) {
        return reportError(res, error, "Loading sales summary");
    }
};

const GetDailySales = async (req, res) => {
    try {
        const period = req.query.date === undefined
            ? getPreviousDailyPeriod()
            : getDailyPeriod(req.query.date);
        return await getPeriodData("daily", period, res);
    } catch (error) {
        return reportError(res, error, "Loading daily sales");
    }
};

const GetMonthlySales = async (req, res) => {
    try {
        const period = req.query.month === undefined
            ? getPreviousMonthlyPeriod()
            : getMonthlyPeriod(req.query.month);
        return await getPeriodData("monthly", period, res);
    } catch (error) {
        return reportError(res, error, "Loading monthly sales");
    }
};

const GetCustomSales = async (req, res) => {
    try {
        const period = getCustomPeriod(req.query.startDate, req.query.endDate);
        return await getPeriodData("custom", period, res);
    } catch (error) {
        return reportError(res, error, "Loading custom sales");
    }
};

const DownloadDailySales = async (req, res) => {
    try {
        const period = req.query.date === undefined
            ? getPreviousDailyPeriod()
            : getDailyPeriod(req.query.date);
        return await sendExcel("daily", period, res);
    } catch (error) {
        return reportError(res, error, "Generating daily sales workbook");
    }
};

const DownloadMonthlySales = async (req, res) => {
    try {
        const period = req.query.month === undefined
            ? getPreviousMonthlyPeriod()
            : getMonthlyPeriod(req.query.month);
        return await sendExcel("monthly", period, res);
    } catch (error) {
        return reportError(res, error, "Generating monthly sales workbook");
    }
};

const DownloadCustomSales = async (req, res) => {
    try {
        const period = getCustomPeriod(req.query.startDate, req.query.endDate);
        return await sendExcel("custom", period, res);
    } catch (error) {
        return reportError(res, error, "Generating custom sales workbook");
    }
};

const SendSalesReport = async (req, res) => {
    try {
        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            return res.status(400).send({ success: false, message: "A valid report request is required" });
        }
        const allowedKeys = ["type", "date", "month", "startDate", "endDate"];
        if (Object.keys(body).some((key) => !allowedKeys.includes(key))) {
            return res.status(400).send({ success: false, message: "Unsupported report request fields" });
        }
        let period;
        if (body.type === "daily" && body.month === undefined && body.startDate === undefined && body.endDate === undefined) {
            period = body.date === undefined ? getPreviousDailyPeriod() : getDailyPeriod(body.date);
        } else if (body.type === "monthly" && body.date === undefined && body.startDate === undefined && body.endDate === undefined) {
            period = body.month === undefined ? getPreviousMonthlyPeriod() : getMonthlyPeriod(body.month);
        } else if (body.type === "custom" && body.date === undefined && body.month === undefined) {
            period = getCustomPeriod(body.startDate, body.endDate);
        } else {
            return res.status(400).send({ success: false, message: "Choose a valid daily, monthly, or custom report period" });
        }

        const result = await generateSalesReport({ type: body.type, period, email: true });
        if (!result.delivery?.sent) {
            return res.status(409).send({
                success: false,
                message: result.delivery?.alreadySent
                    ? "This report has already been emailed to the configured owner."
                    : "This report is already being emailed. Check report history shortly.",
                data: { reportKey: result.reportKey, emailStatus: result.delivery?.status },
            });
        }
        return res.status(200).send({
            success: true,
            message: "Sales report emailed to the configured owner.",
            data: {
                reportKey: result.reportKey,
                filename: result.filename,
                emailStatus: result.delivery.status,
            },
        });
    } catch (error) {
        if (error.code === "SALES_REPORT_EMAIL_NOT_CONFIGURED" || error.code === "SALES_REPORT_SMTP_NOT_CONFIGURED") {
            console.error("Sales report email is not configured:", error.code);
            return res.status(503).send({ success: false, message: error.message });
        }
        return reportError(res, error, "Sending sales report");
    }
};

const GetSalesReportHistory = async (_req, res) => {
    try {
        return res.status(200).send({ success: true, data: await getReportHistory() });
    } catch (error) {
        return reportError(res, error, "Loading sales report history");
    }
};

module.exports = {
    GetSalesSummary,
    GetDailySales,
    GetMonthlySales,
    GetCustomSales,
    DownloadDailySales,
    DownloadMonthlySales,
    DownloadCustomSales,
    SendSalesReport,
    GetSalesReportHistory,
};
