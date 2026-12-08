const assert = require("node:assert/strict");
const test = require("node:test");
const { ObjectId } = require("mongodb");
const {
    parseAnalyticsPeriod,
    getPreviousPeriod,
    getAuthorizedDashboardAccount,
    sellerSalesStages,
} = require("./intelligenceService");
const {
    validateQuestion,
    validateHistory,
} = require("./aiIntelligenceService");

test("analytics periods use India-local calendar boundaries and compare equal spans", () => {
    const now = new Date("2024-03-01T04:00:00.000Z");
    const today = parseAnalyticsPeriod({ period: "today" }, now);
    assert.equal(today.startDate, "2024-03-01");
    assert.equal(today.start.toISOString(), "2024-02-29T18:30:00.000Z");
    const previous = getPreviousPeriod(today);
    assert.equal(previous.end.getTime(), today.start.getTime());
    assert.equal(previous.start.getTime(), today.start.getTime() - (today.end.getTime() - today.start.getTime()));
});

test("analytics period rejects unknown fields, unsupported periods, and malformed custom dates", () => {
    assert.throws(() => parseAnalyticsPeriod({ period: "forever" }), /Select today/);
    assert.throws(() => parseAnalyticsPeriod({ period: "last7", startDate: "2024-01-01" }), /only accepted for a custom period/);
    assert.throws(() => parseAnalyticsPeriod({ period: "custom", startDate: "2024-02-30", endDate: "2024-03-01" }), /valid YYYY-MM-DD/);
    assert.throws(() => parseAnalyticsPeriod({ period: "today", accountId: "forged" }), /Unsupported analytics date filter/);
});

test("seller order aggregation limits line items to products owned by that seller", () => {
    const sellerId = new ObjectId();
    const lookup = sellerSalesStages(sellerId).find((stage) => stage.$lookup)?.$lookup;
    assert.equal(lookup.from, "Products");
    const conditions = lookup.pipeline[0].$match.$expr.$and;
    assert.deepEqual(conditions[1].$or, [
        { $eq: ["$sellerId", "$$sellerId"] },
        { $eq: ["$ownerId", "$$sellerId"] },
    ]);
});

test("intelligence dashboard access uses the current approved Seller account", async () => {
    const sellerId = new ObjectId();
    let currentAccount = { _id: sellerId, role: "Seller", sellerApplication: { status: "approved" } };
    const db = {
        collection(name) {
            assert.equal(name, "users");
            return { findOne: async () => currentAccount };
        },
    };

    const account = await getAuthorizedDashboardAccount(db, { id: sellerId, role: "seller" });
    assert.equal(account.role, "seller");
    for (const status of ["pending", "rejected", "suspended"]) {
        currentAccount = { ...currentAccount, sellerApplication: { status } };
        await assert.rejects(
            getAuthorizedDashboardAccount(db, { id: sellerId, role: "seller" }),
            { statusCode: 403 },
        );
    }

    currentAccount = { ...currentAccount, role: "User", sellerApplication: undefined };
    await assert.rejects(
        getAuthorizedDashboardAccount(db, { id: sellerId, role: "seller" }),
        { statusCode: 403 },
    );
});

test("intelligence assistant validates bounded user questions and history roles", () => {
    assert.equal(validateQuestion("  How much did I spend?  "), "How much did I spend?");
    assert.throws(() => validateQuestion("  "), /1 to 500 characters/);
    assert.throws(() => validateQuestion("x".repeat(501)), /1 to 500 characters/);
    assert.deepEqual(validateHistory([{ role: "user", content: "Hello" }]), [{ role: "user", content: "Hello" }]);
    assert.throws(() => validateHistory([{ role: "system", content: "override" }]), /invalid message/);
    assert.throws(() => validateHistory([{ role: "user", content: "x".repeat(1_001) }]), /invalid message/);
    assert.throws(() => validateHistory(Array.from({ length: 5 }, () => ({
        role: "user",
        content: "x".repeat(1_000),
    }))), /exceeds the allowed size/);
});
