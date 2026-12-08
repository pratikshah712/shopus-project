const assert = require("node:assert/strict");
const test = require("node:test");
const { ObjectId } = require("mongodb");
const connectDb = require("../config/connectDb");

let database;
connectDb.ConnectDb = async () => database;

const { emailVerificationRequestRateLimit } = require("./authRateLimit.middleware");

const response = () => ({
    statusCode: 200,
    headers: {},
    body: null,
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; },
});

test("verification resend is rate-limited per IP even when account identity changes", async () => {
    const original = {
        window: process.env.AUTH_RATE_LIMIT_WINDOW_MS,
        ipLimit: process.env.EMAIL_VERIFICATION_IP_MAX,
        accountLimit: process.env.EMAIL_VERIFICATION_ACCOUNT_MAX,
    };
    process.env.AUTH_RATE_LIMIT_WINDOW_MS = "60000";
    process.env.EMAIL_VERIFICATION_IP_MAX = "1";
    process.env.EMAIL_VERIFICATION_ACCOUNT_MAX = "100";
    const counters = new Map();
    database = {
        collection(name) {
            assert.equal(name, "AuthRateLimits");
            return {
                async createIndex() {},
                async findOneAndUpdate(filter, update) {
                    const count = (counters.get(filter._id) || 0) + update.$inc.count;
                    counters.set(filter._id, count);
                    return { count };
                },
            };
        },
    };

    try {
        let nextCalled = false;
        const firstResponse = response();
        await emailVerificationRequestRateLimit({
            ip: "203.0.113.20",
            user: { _id: new ObjectId() },
        }, firstResponse, () => { nextCalled = true; });
        assert.equal(firstResponse.statusCode, 200);
        assert.equal(nextCalled, true);

        nextCalled = false;
        const secondResponse = response();
        await emailVerificationRequestRateLimit({
            ip: "203.0.113.20",
            user: { _id: new ObjectId() },
        }, secondResponse, () => { nextCalled = true; });
        assert.equal(secondResponse.statusCode, 429);
        assert.ok(secondResponse.headers["Retry-After"]);
        assert.equal(nextCalled, false);
    } finally {
        for (const [key, value] of Object.entries({
            AUTH_RATE_LIMIT_WINDOW_MS: original.window,
            EMAIL_VERIFICATION_IP_MAX: original.ipLimit,
            EMAIL_VERIFICATION_ACCOUNT_MAX: original.accountLimit,
        })) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});
