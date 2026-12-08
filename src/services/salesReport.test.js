const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const test = require("node:test");
const {
    getCustomPeriod,
    getDailyPeriod,
    getMonthlyPeriod,
    getPreviousDailyPeriod,
    getPreviousMonthlyPeriod,
    fillDailyBreakdown,
    fillTrendRows,
} = require("./salesReportService");
const { createSalesWorkbook } = require("./salesReportDelivery");

test("daily report boundaries use Asia/Kolkata calendar days", () => {
    const period = getDailyPeriod("2024-01-01");
    assert.equal(period.start.toISOString(), "2023-12-31T18:30:00.000Z");
    assert.equal(period.end.toISOString(), "2024-01-01T18:30:00.000Z");
    assert.equal(getPreviousDailyPeriod(new Date("2024-01-01T12:00:00.000Z")).startDate, "2023-12-31");
});

test("monthly report includes leap day and previous-month helper crosses year boundaries", () => {
    const period = getMonthlyPeriod("2024-02");
    assert.equal(period.startDate, "2024-02-01");
    assert.equal(period.endDate, "2024-02-29");
    assert.equal(period.end.toISOString(), "2024-02-29T18:30:00.000Z");
    assert.equal(getPreviousMonthlyPeriod(new Date("2024-01-15T12:00:00.000Z")).startDate, "2023-12-01");
});

test("custom periods accept 366 days and reject invalid or oversized ranges", () => {
    assert.equal(getCustomPeriod("2024-01-01", "2024-12-31").endDate, "2024-12-31");
    assert.throws(() => getCustomPeriod("2024-02-30", "2024-03-01"), /valid YYYY-MM-DD/);
    assert.throws(() => getCustomPeriod("2024-01-02", "2024-01-01"), /on or before/);
    assert.throws(() => getCustomPeriod("2023-01-01", "2024-01-02"), /limited to 366 days/);
});

test("daily breakdown fills dates with no orders", () => {
    const result = fillDailyBreakdown("2024-06-01", "2024-06-03", [
        { _id: "2024-06-02", revenue: 25, orders: 1, realizedOrders: 1, productsSold: 2, codRevenue: 25, onlineRevenue: 0 },
    ]);
    assert.deepEqual(result.map((row) => row._id), ["2024-06-01", "2024-06-02", "2024-06-03"]);
    assert.equal(result[0].revenue, 0);
    assert.equal(result[0].orders, 0);
    assert.equal(result[1].revenue, 25);
    assert.equal(result[2].productsSold, 0);
});

test("dashboard trend series fills missing calendar buckets", () => {
    const result = fillTrendRows(
        [{ _id: "2024-02", revenue: 9, orders: 1 }],
        "2024-01",
        "2024-03",
        "month",
    );
    assert.deepEqual(result.map((row) => row._id), ["2024-01", "2024-02", "2024-03"]);
    assert.equal(result[0].orders, 0);
    assert.equal(result[1].revenue, 9);
    assert.equal(result[2].revenue, 0);
});

test("sales workbook includes summary, named order details, performance, and every day", async () => {
    const period = getDailyPeriod("2024-01-01");
    const buffer = await createSalesWorkbook({
        type: "daily",
        period,
        report: {
            summary: {
                totalRevenue: 25,
                totalOrders: 1,
                realizedOrders: 1,
                totalProductsSold: 2,
                averageOrderValue: 25,
                codRevenue: 25,
                onlineRevenue: 0,
                successfulOnlinePayments: 0,
                cancelledOrders: 0,
                refundedOrders: 0,
                refundedAmount: 0,
            },
            orders: [{
                orderId: "order-1",
                customerName: "Ada Customer",
                orderDate: new Date("2023-12-31T18:30:00.000Z"),
                productNames: ["Widget"],
                quantities: [2],
                unitPrices: [12.5],
                total: 25,
                paymentMethod: "cod",
                paymentStatus: "pending",
                orderStatus: "delivered",
            }],
            topProducts: [],
            topCategories: [],
            dailyBreakdown: fillDailyBreakdown("2024-01-01", "2024-01-01", []),
        },
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), [
        "Sales Summary",
        "Order Details",
        "Product Performance",
        "Category Performance",
        "Daily Breakdown",
    ]);
    const orderSheet = workbook.getWorksheet("Order Details");
    assert.equal(orderSheet.getRow(2).getCell(2).value, "Ada Customer");
    assert.equal(orderSheet.getRow(2).getCell(3).value.toISOString(), "2023-12-31T18:30:00.000Z");
    assert.equal(orderSheet.getRow(1).values.includes("email"), false);
    const breakdown = workbook.getWorksheet("Daily Breakdown");
    assert.equal(breakdown.getRow(2).getCell(1).value.toISOString(), "2024-01-01T00:00:00.000Z");
});
