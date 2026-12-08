const assert = require("node:assert/strict");
const test = require("node:test");
const { ObjectId } = require("mongodb");
const {
    RETURN_WINDOW_MS,
    getDeliveredAt,
    isWithinReturnWindow,
    getRemainingQuantity,
    calculateRequestAmount,
    hasRefundCapacity,
} = require("./returnRequests");
const { buildPublicProductFilter } = require("./productModeration");
const { createAndSendVerification, verifyEmailToken } = require("./emailVerification");

test("return requests require a known delivery time and expire seven days after delivery", () => {
    const now = new Date("2026-03-10T12:00:00.000Z");
    const deliveredAt = new Date(now.getTime() - RETURN_WINDOW_MS + 1);
    assert.equal(isWithinReturnWindow({ orderStatus: "delivered", deliveredAt }, now), true);
    assert.equal(isWithinReturnWindow({ orderStatus: "delivered", deliveredAt: new Date(now.getTime() - RETURN_WINDOW_MS - 1) }, now), false);
    assert.equal(isWithinReturnWindow({ orderStatus: "delivered" }, now), false);
    assert.equal(getDeliveredAt({ activityHistory: [{ type: "order.status_changed", status: "delivered", createdAt: deliveredAt }] }).getTime(), deliveredAt.getTime());
});

test("remaining return quantities include open requests but ignore rejected and cancelled requests", () => {
    const item = { quantity: 5 };
    const requests = [
        { quantity: 1, status: "pending" },
        { quantity: 1, status: "manual_processing" },
        { quantity: 2, status: "rejected" },
        { quantity: 1, status: "cancelled" },
    ];
    assert.equal(getRemainingQuantity(item, requests), 3);
    assert.equal(calculateRequestAmount({ price: 12.34 }, 2), 24.68);
    assert.equal(calculateRequestAmount({ price: "invalid" }, 1), null);
    assert.equal(hasRefundCapacity(100, [30, 20], 50), true);
    assert.equal(hasRefundCapacity(100, [30, 20], 50.01), false);
    assert.equal(hasRefundCapacity(100, ["invalid"], 1), false);
    assert.equal(hasRefundCapacity(100, [-1], 1), false);
});

test("public product filter preserves catalog filters and includes only approved or legacy products", () => {
    const filter = buildPublicProductFilter({ brand: "ShopUs", $expr: { $gt: ["$qty", 0] } });
    assert.equal(filter.brand, "ShopUs");
    assert.deepEqual(filter.$expr, { $gt: ["$qty", 0] });
    assert.deepEqual(filter.$or, [
        { moderationStatus: { $exists: false } },
        { moderationStatus: "approved" },
    ]);
});

test("email verification stores only a hash and consumes a valid token once", async () => {
    const originalEnv = {
        nodeEnv: process.env.NODE_ENV,
        smtpHost: process.env.SMTP_HOST,
        smtpPort: process.env.SMTP_PORT,
        smtpUser: process.env.SMTP_USER,
        smtpPassword: process.env.SMTP_PASSWORD,
        emailFrom: process.env.EMAIL_FROM,
        shopUrl: process.env.SHOP_URL,
    };
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASSWORD;
    delete process.env.EMAIL_FROM;
    process.env.NODE_ENV = "test";
    process.env.SHOP_URL = "http://localhost:5173";

    const user = { _id: new ObjectId(), email: "verification@example.test", emailVerified: false };
    let storedVerification;
    let consumed = false;
    const users = {
        async createIndex() { return "email_verification_token_hash"; },
        async updateOne(filter, update) {
            if (update.$set?.emailVerification) {
                storedVerification = update.$set.emailVerification;
                return { matchedCount: 1, modifiedCount: 1 };
            }
            const expiryCondition = filter["emailVerification.expiresAt"]?.$gt;
            if (
                filter["emailVerification.tokenHash"] === storedVerification?.tokenHash &&
                storedVerification.expiresAt > expiryCondition &&
                !consumed
            ) {
                consumed = true;
                return { matchedCount: 1, modifiedCount: 1 };
            }
            return { matchedCount: 0, modifiedCount: 0 };
        },
    };

    try {
        const result = await createAndSendVerification(users, user);
        const token = new URL(result.developmentVerificationUrl).searchParams.get("token");
        assert.match(token, /^[a-f0-9]{64}$/);
        assert.notEqual(storedVerification.tokenHash, token);
        assert.ok(storedVerification.expiresAt > new Date());
        storedVerification.expiresAt = new Date(Date.now() - 1);
        assert.equal(await verifyEmailToken(users, token), false);
        const freshResult = await createAndSendVerification(users, user);
        const freshToken = new URL(freshResult.developmentVerificationUrl).searchParams.get("token");
        consumed = false;
        assert.equal(await verifyEmailToken(users, freshToken), true);
        assert.equal(await verifyEmailToken(users, freshToken), false);
        assert.equal(await verifyEmailToken(users, "invalid"), false);
    } finally {
        for (const [key, value] of Object.entries({
            NODE_ENV: originalEnv.nodeEnv,
            SMTP_HOST: originalEnv.smtpHost,
            SMTP_PORT: originalEnv.smtpPort,
            SMTP_USER: originalEnv.smtpUser,
            SMTP_PASSWORD: originalEnv.smtpPassword,
            EMAIL_FROM: originalEnv.emailFrom,
            SHOP_URL: originalEnv.shopUrl,
        })) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});
