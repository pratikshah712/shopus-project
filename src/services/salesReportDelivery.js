const ExcelJS = require("exceljs");
const cron = require("node-cron");
const nodemailer = require("nodemailer");
const { ConnectDb } = require("../config/connectDb");
const {
    TIME_ZONE,
    MAX_EXCEL_ORDER_ROWS,
    localDateToUtc,
    getPreviousDailyPeriod,
    getPreviousMonthlyPeriod,
    getReportBundle,
} = require("./salesReportService");

const REPORTS_COLLECTION = "SalesReportLogs";
let dailyTask;
let monthlyTask;

const escapeHtml = (value) => String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const formatDate = (dateString) => {
    const [year, month, day] = dateString.split("-");
    return `${day}-${month}-${year}`;
};

const getMonthLabel = (dateString) => new Intl.DateTimeFormat("en", {
    month: "long",
    year: "numeric",
    timeZone: TIME_ZONE,
}).format(localDateToUtc(`${dateString.slice(0, 7)}-01`));

const getPeriodLabel = (type, period) => {
    if (type === "daily") return formatDate(period.startDate);
    if (type === "monthly") return getMonthLabel(period.startDate);
    return `${formatDate(period.startDate)} to ${formatDate(period.endDate)}`;
};

const getFilename = (type, period) => {
    if (type === "daily") return `ShopUs_Daily_Sales_${formatDate(period.startDate)}.xlsx`;
    if (type === "monthly") {
        const monthYear = getMonthLabel(period.startDate).replace(/\s+/g, "_");
        return `ShopUs_Monthly_Sales_${monthYear}.xlsx`;
    }
    return `ShopUs_Custom_Sales_${formatDate(period.startDate)}_to_${formatDate(period.endDate)}.xlsx`;
};

const getEmailSubject = (type, period) => {
    if (type === "daily") return `ShopUs Daily Sales Report - ${formatDate(period.startDate)}`;
    if (type === "monthly") return `ShopUs Monthly Sales Report - ${getMonthLabel(period.startDate)}`;
    return `ShopUs Custom Sales Report - ${formatDate(period.startDate)} to ${formatDate(period.endDate)}`;
};

const getCurrencyFormat = () => '"₹"#,##0.00;[Red]-"₹"#,##0.00';

const styleHeader = (row) => {
    row.height = 24;
    row.font = { bold: true, color: { argb: "FFFFFFFF" } };
    row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF4F46E5" } };
    row.alignment = { vertical: "middle", wrapText: true };
    row.eachCell((cell) => {
        cell.border = {
            bottom: { style: "thin", color: { argb: "FF312E81" } },
        };
    });
};

const addTableSheet = (workbook, { name, columns, rows, currencyColumns = [], dateColumns = [] }) => {
    const sheet = workbook.addWorksheet(name);
    sheet.columns = columns;
    sheet.addRows(rows);
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    if (columns.length) {
        sheet.autoFilter = {
            from: { row: 1, column: 1 },
            to: { row: 1, column: columns.length },
        };
    }
    styleHeader(sheet.getRow(1));
    for (const column of currencyColumns) {
        sheet.getColumn(column).numFmt = getCurrencyFormat();
    }
    for (const column of dateColumns) {
        sheet.getColumn(column).numFmt = "dd-mm-yyyy";
    }
    sheet.eachRow((row, rowNumber) => {
        if (rowNumber > 1) {
            row.eachCell((cell) => {
                cell.border = { bottom: { style: "hair", color: { argb: "FFD1D5DB" } } };
                cell.alignment = { vertical: "top", wrapText: true };
            });
        }
    });
    return sheet;
};

const createSalesWorkbook = async ({ type, period, report }) => {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "ShopUs";
    workbook.subject = `${type} sales report`;
    workbook.title = `ShopUs ${type} sales report`;
    workbook.company = "ShopUs";
    workbook.created = new Date();
    workbook.modified = new Date();

    const summary = report.summary;
    const summarySheet = workbook.addWorksheet("Sales Summary");
    summarySheet.columns = [
        { header: "Metric", key: "metric", width: 34 },
        { header: "Value", key: "value", width: 28 },
    ];
    summarySheet.mergeCells("A1:B1");
    summarySheet.getCell("A1").value = `ShopUs ${type[0].toUpperCase()}${type.slice(1)} Sales Report`;
    summarySheet.getCell("A1").font = { bold: true, size: 18, color: { argb: "FF312E81" } };
    summarySheet.getCell("A1").alignment = { vertical: "middle" };
    summarySheet.getRow(1).height = 30;
    summarySheet.mergeCells("A2:B2");
    summarySheet.getCell("A2").value = `Report period: ${getPeriodLabel(type, period)} (${TIME_ZONE})`;
    summarySheet.getCell("A2").font = { italic: true, color: { argb: "FF4B5563" } };
    summarySheet.addRow([]);
    summarySheet.addRow(["Metric", "Value"]);
    styleHeader(summarySheet.getRow(4));
    summarySheet.addRows([
        ["Total revenue (net)", summary.totalRevenue],
        ["Total orders", summary.totalOrders],
        ["Realized orders", summary.realizedOrders],
        ["Total products sold", summary.totalProductsSold],
        ["Average order value", summary.averageOrderValue],
        ["COD revenue", summary.codRevenue],
        ["Online payment revenue", summary.onlineRevenue],
        ["Successful online payments", summary.successfulOnlinePayments],
        ["Cancelled orders", summary.cancelledOrders],
        ["Refunded orders", summary.refundedOrders],
        ["Refunded amount", summary.refundedAmount],
    ]);
    summarySheet.getColumn(2).numFmt = getCurrencyFormat();
    for (const rowNumber of [6, 7, 8, 12, 13, 14]) {
        summarySheet.getCell(`B${rowNumber}`).numFmt = "0";
    }
    summarySheet.views = [{ state: "frozen", ySplit: 4 }];
    summarySheet.autoFilter = { from: "A4", to: "B4" };
    summarySheet.eachRow((row, rowNumber) => {
        if (rowNumber > 4) {
            row.eachCell((cell) => {
                cell.border = { bottom: { style: "hair", color: { argb: "FFD1D5DB" } } };
            });
        }
    });

    const orders = report.orders.map((order) => ({
        orderId: order.orderId,
        customerName: order.customerName,
        orderDate: order.orderDate,
        productNames: (order.productNames || []).join(", "),
        quantities: (order.quantities || []).join(", "),
        unitPrices: (order.unitPrices || []).map((price) => Number(price).toFixed(2)).join(", "),
        total: order.total,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        orderStatus: order.orderStatus,
    }));
    addTableSheet(workbook, {
        name: "Order Details",
        columns: [
            { header: "Order ID", key: "orderId", width: 27 },
            { header: "Customer", key: "customerName", width: 24 },
            { header: "Order Date", key: "orderDate", width: 16 },
            { header: "Products", key: "productNames", width: 46 },
            { header: "Quantities", key: "quantities", width: 15 },
            { header: "Unit Prices (₹)", key: "unitPrices", width: 20 },
            { header: "Order Total (₹)", key: "total", width: 19 },
            { header: "Payment Method", key: "paymentMethod", width: 18 },
            { header: "Payment Status", key: "paymentStatus", width: 18 },
            { header: "Order Status", key: "orderStatus", width: 18 },
        ],
        rows: orders,
        currencyColumns: [7],
        dateColumns: [3],
    });

    addTableSheet(workbook, {
        name: "Product Performance",
        columns: [
            { header: "Product", key: "name", width: 40 },
            { header: "Product ID", key: "productId", width: 28 },
            { header: "Quantity Sold", key: "quantitySold", width: 18 },
            { header: "Sales Amount (₹)", key: "salesAmount", width: 20 },
            { header: "Orders", key: "orderCount", width: 14 },
        ],
        rows: report.topProducts.map((product) => ({
            name: product.name || "Product",
            productId: product._id ? String(product._id) : "",
            quantitySold: product.quantitySold,
            salesAmount: product.salesAmount,
            orderCount: product.orderCount,
        })),
        currencyColumns: [4],
    });

    addTableSheet(workbook, {
        name: "Category Performance",
        columns: [
            { header: "Category", key: "category", width: 36 },
            { header: "Quantity Sold", key: "quantitySold", width: 18 },
            { header: "Sales Amount (₹)", key: "salesAmount", width: 20 },
            { header: "Orders", key: "orderCount", width: 14 },
        ],
        rows: report.topCategories.map((category) => ({
            category: category._id || "Uncategorized",
            quantitySold: category.quantitySold,
            salesAmount: category.salesAmount,
            orderCount: category.orderCount,
        })),
        currencyColumns: [3],
    });

    addTableSheet(workbook, {
        name: "Daily Breakdown",
        columns: [
            { header: "Date", key: "date", width: 18 },
            { header: "Orders", key: "orders", width: 14 },
            { header: "Products Sold", key: "productsSold", width: 18 },
            { header: "Revenue (₹)", key: "revenue", width: 20 },
            { header: "COD Revenue (₹)", key: "codRevenue", width: 20 },
            { header: "Online Revenue (₹)", key: "onlineRevenue", width: 22 },
        ],
        rows: report.dailyBreakdown.map((row) => ({
            date: new Date(`${row._id}T00:00:00.000Z`),
            orders: row.orders,
            productsSold: row.productsSold,
            revenue: row.revenue,
            codRevenue: row.codRevenue,
            onlineRevenue: row.onlineRevenue,
        })),
        currencyColumns: [4, 5, 6],
        dateColumns: [1],
    });

    return workbook.xlsx.writeBuffer();
};

const getOwnerEmail = () => {
    const email = process.env.SALES_REPORT_OWNER_EMAIL?.trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        const error = new Error("SALES_REPORT_OWNER_EMAIL must be configured with a valid owner email.");
        error.code = "SALES_REPORT_EMAIL_NOT_CONFIGURED";
        throw error;
    }
    return email;
};

const createReportTransporter = () => {
    const { SMTP_HOST: host, SMTP_PORT, SMTP_USER: user, SMTP_PASSWORD: password, EMAIL_FROM: from } = process.env;
    const port = Number(SMTP_PORT);
    if (host?.includes("@")) {
        const error = new Error("SMTP_HOST must be an SMTP server hostname, not an email address.");
        error.code = "SALES_REPORT_SMTP_NOT_CONFIGURED";
        throw error;
    }
    if (!host || !Number.isInteger(port) || !user || !password || !from) {
        const error = new Error("SMTP is not configured for sales report delivery.");
        error.code = "SALES_REPORT_SMTP_NOT_CONFIGURED";
        throw error;
    }
    return {
        from,
        transporter: nodemailer.createTransport({
            host,
            port,
            secure: port === 465,
            auth: { user, pass: password },
            connectionTimeout: 15_000,
            greetingTimeout: 15_000,
            socketTimeout: 30_000,
        }),
    };
};

const formatCurrency = (amount) => new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
}).format(Number(amount || 0));

const createEmailContent = ({ type, period, report }) => {
    const summary = report.summary;
    const topCount = type === "monthly" ? 10 : 5;
    const topProducts = report.topProducts.slice(0, topCount);
    const topProductLines = topProducts.length
        ? topProducts.map((product, index) => `${index + 1}. ${product.name} — ${product.quantitySold} units — ${formatCurrency(product.salesAmount)}`)
        : ["No product sales in this period."];
    const categoryLines = type === "monthly"
        ? report.topCategories.slice(0, 10).map((category, index) => `${index + 1}. ${category._id} — ${formatCurrency(category.salesAmount)}`)
        : [];
    const salesDays = report.dailyBreakdown.filter((row) => row.revenue > 0);
    const highestSalesDay = [...salesDays].sort((left, right) => right.revenue - left.revenue)[0];
    const lowestSalesDay = [...salesDays].sort((left, right) => left.revenue - right.revenue)[0];
    const title = type === "daily" ? "Daily" : type === "monthly" ? "Monthly" : "Custom";
    const text = [
        `ShopUs ${title} Sales Report`,
        `Period: ${getPeriodLabel(type, period)}`,
        `Total revenue: ${formatCurrency(summary.totalRevenue)}`,
        `Total orders: ${summary.totalOrders}`,
        `Realized orders: ${summary.realizedOrders}`,
        `Products sold: ${summary.totalProductsSold}`,
        `Average order value: ${formatCurrency(summary.averageOrderValue)}`,
        `Successful online payments: ${summary.successfulOnlinePayments}`,
        `COD revenue: ${formatCurrency(summary.codRevenue)}`,
        `Online payment revenue: ${formatCurrency(summary.onlineRevenue)}`,
        `Cancelled orders: ${summary.cancelledOrders}`,
        `Refunded orders: ${summary.refundedOrders}`,
        `Refunded amount: ${formatCurrency(summary.refundedAmount)}`,
        "",
        `Top ${topCount} products:`,
        ...topProductLines,
        ...(categoryLines.length ? ["", "Top-selling categories:", ...categoryLines] : []),
        ...(type === "monthly" ? [
            "",
            "Daily revenue:",
            ...report.dailyBreakdown.map((row) => `${row._id}: ${formatCurrency(row.revenue)}`),
            "",
            `Highest sales day: ${highestSalesDay ? `${highestSalesDay._id} — ${formatCurrency(highestSalesDay.revenue)}` : "No sales"}`,
            `Lowest sales day: ${lowestSalesDay ? `${lowestSalesDay._id} — ${formatCurrency(lowestSalesDay.revenue)}` : "No sales"}`,
        ] : []),
    ].join("\n");
    const html = `<div style="font-family:Arial,sans-serif;color:#1f2937;max-width:680px;margin:auto"><h1 style="color:#4f46e5">ShopUs ${title} Sales Report</h1><p><strong>Period:</strong> ${escapeHtml(getPeriodLabel(type, period))} (${TIME_ZONE})</p><table style="border-collapse:collapse;width:100%">${[
        ["Total revenue", formatCurrency(summary.totalRevenue)],
        ["Total orders", summary.totalOrders],
        ["Realized orders", summary.realizedOrders],
        ["Products sold", summary.totalProductsSold],
        ["Average order value", formatCurrency(summary.averageOrderValue)],
        ["Successful online payments", summary.successfulOnlinePayments],
        ["COD revenue", formatCurrency(summary.codRevenue)],
        ["Online payment revenue", formatCurrency(summary.onlineRevenue)],
        ["Cancelled orders", summary.cancelledOrders],
        ["Refunded orders", summary.refundedOrders],
        ["Refunded amount", formatCurrency(summary.refundedAmount)],
    ].map(([label, value]) => `<tr><th style="text-align:left;padding:8px;border-bottom:1px solid #ddd">${escapeHtml(label)}</th><td style="padding:8px;border-bottom:1px solid #ddd">${escapeHtml(value)}</td></tr>`).join("")}</table><h2>Top ${topCount} products</h2><ol>${topProductLines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ol>${categoryLines.length ? `<h2>Top-selling categories</h2><ol>${categoryLines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ol>` : ""}${type === "monthly" ? `<h2>Daily revenue</h2><ul>${report.dailyBreakdown.map((row) => `<li>${escapeHtml(row._id)}: ${escapeHtml(formatCurrency(row.revenue))}</li>`).join("")}</ul><p><strong>Highest sales day:</strong> ${escapeHtml(highestSalesDay ? `${highestSalesDay._id} — ${formatCurrency(highestSalesDay.revenue)}` : "No sales")}<br><strong>Lowest sales day:</strong> ${escapeHtml(lowestSalesDay ? `${lowestSalesDay._id} — ${formatCurrency(lowestSalesDay.revenue)}` : "No sales")}</p>` : ""}<p>The Excel workbook is attached.</p></div>`;
    return { text, html };
};

const getReportKey = (type, period) => `${type}:${period.startDate}:${period.endDate}`;

const logGeneratedReport = async (type, period, filename) => {
    const now = new Date();
    const key = getReportKey(type, period);
    await (await ConnectDb()).collection(REPORTS_COLLECTION).updateOne(
        { _id: key },
        {
            $set: { filename, generatedAt: now, reportType: type, periodStart: period.start, periodEnd: period.end },
            $setOnInsert: { createdAt: now, emailStatus: "not_sent", emailAttempts: 0 },
        },
        { upsert: true },
    );
    return key;
};

const claimEmailDelivery = async ({ key, type, period, filename, recipient }) => {
    const now = new Date();
    const reports = (await ConnectDb()).collection(REPORTS_COLLECTION);
    try {
        const report = await reports.findOneAndUpdate(
            { _id: key, emailStatus: { $nin: ["sent", "sending"] } },
            {
                $set: {
                    emailStatus: "sending",
                    recipient,
                    filename,
                    reportType: type,
                    periodStart: period.start,
                    periodEnd: period.end,
                    lastAttemptAt: now,
                    failureReason: null,
                },
                $setOnInsert: { createdAt: now, generatedAt: now },
                $inc: { emailAttempts: 1 },
            },
            { upsert: true, returnDocument: "after" },
        );
        return { claimed: true, report };
    } catch (error) {
        if (error.code !== 11000) throw error;
        const existing = await reports.findOne({ _id: key });
        if (existing?.emailStatus === "sent") return { claimed: false, alreadySent: true, report: existing };
        if (existing?.emailStatus === "sending") return { claimed: false, alreadySending: true, report: existing };
        throw error;
    }
};

const sendReportEmail = async ({ type, period, filename, buffer, report }) => {
    const recipient = process.env.SALES_REPORT_OWNER_EMAIL?.trim() || null;
    const key = getReportKey(type, period);
    const claim = await claimEmailDelivery({ key, type, period, filename, recipient });
    if (!claim.claimed) {
        return {
            sent: false,
            alreadySent: Boolean(claim.alreadySent),
            status: claim.report?.emailStatus || "sending",
        };
    }

    const db = await ConnectDb();
    let transporter;
    try {
        const ownerEmail = getOwnerEmail();
        const smtp = createReportTransporter();
        transporter = smtp.transporter;
        const content = createEmailContent({ type, period, report });
        await transporter.sendMail({
            from: smtp.from,
            to: ownerEmail,
            subject: getEmailSubject(type, period),
            text: content.text,
            html: content.html,
            attachments: [{ filename, content: Buffer.from(buffer), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }],
        });
        await db.collection(REPORTS_COLLECTION).updateOne(
            { _id: key, emailStatus: "sending" },
            { $set: { emailStatus: "sent", emailedAt: new Date(), failureReason: null } },
        );
        return { sent: true, alreadySent: false, status: "sent" };
    } catch (error) {
        await db.collection(REPORTS_COLLECTION).updateOne(
            { _id: key, emailStatus: "sending" },
            {
                $set: {
                    emailStatus: "failed",
                    failedAt: new Date(),
                    failureReason: String(error.message || "Email delivery failed").slice(0, 300),
                },
            },
        );
        console.error("Sales report email delivery failed:", error.code || error.name || "Error");
        throw error;
    } finally {
        transporter?.close();
    }
};

const generateSalesReport = async ({ type, period, email = false }) => {
    const report = await getReportBundle(period, type);
    const buffer = await createSalesWorkbook({ type, period, report });
    const filename = getFilename(type, period);
    const reportKey = await logGeneratedReport(type, period, filename);
    const delivery = email
        ? await sendReportEmail({ type, period, filename, buffer, report })
        : null;
    return { buffer, filename, report, reportKey, delivery };
};

const getReportHistory = async (limit = 50) => (await ConnectDb())
    .collection(REPORTS_COLLECTION)
    .find({}, {
        projection: {
            reportType: 1,
            periodStart: 1,
            periodEnd: 1,
            recipient: 1,
            generatedAt: 1,
            emailStatus: 1,
            emailedAt: 1,
            failedAt: 1,
            failureReason: 1,
            filename: 1,
            emailAttempts: 1,
        },
    })
    .sort({ generatedAt: -1 })
    .limit(limit)
    .toArray();

const runScheduledReport = async (type, period) => {
    try {
        const result = await generateSalesReport({ type, period, email: true });
        if (result.delivery?.sent) {
            console.info("Scheduled sales report delivered:", JSON.stringify({
                reportType: type,
                startDate: period.startDate,
                endDate: period.endDate,
            }));
        } else {
            console.info("Scheduled sales report was not sent:", JSON.stringify({
                reportType: type,
                startDate: period.startDate,
                emailStatus: result.delivery?.status,
            }));
        }
    } catch (error) {
        console.error("Scheduled sales report failed:", JSON.stringify({
            reportType: type,
            startDate: period.startDate,
            code: error.code || error.name || "Error",
        }));
    }
};

const startSalesReportScheduler = () => {
    if (dailyTask || monthlyTask) return false;
    dailyTask = cron.schedule("0 8 * * *", () => {
        void runScheduledReport("daily", getPreviousDailyPeriod());
    }, { timezone: TIME_ZONE, noOverlap: true });
    monthlyTask = cron.schedule("0 8 1 * *", () => {
        void runScheduledReport("monthly", getPreviousMonthlyPeriod());
    }, { timezone: TIME_ZONE, noOverlap: true });
    return true;
};

const stopSalesReportScheduler = () => {
    dailyTask?.stop();
    monthlyTask?.stop();
    dailyTask = undefined;
    monthlyTask = undefined;
};

module.exports = {
    REPORTS_COLLECTION,
    MAX_EXCEL_ORDER_ROWS,
    getFilename,
    getEmailSubject,
    createSalesWorkbook,
    getOwnerEmail,
    getReportKey,
    logGeneratedReport,
    sendReportEmail,
    generateSalesReport,
    getReportHistory,
    startSalesReportScheduler,
    stopSalesReportScheduler,
};
