const { createHash } = require("crypto");
const { ConnectDb } = require("../config/connectDb");

const getPositiveInteger = (value, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

let indexesPromise;

const ensureIndexes = (collection) => {
    if (!indexesPromise) {
        indexesPromise = collection.createIndex(
            { expiresAt: 1 },
            { expireAfterSeconds: 0, name: "auth_rate_limit_expiry" },
        ).catch((error) => {
            indexesPromise = undefined;
            throw error;
        });
    }
    return indexesPromise;
};

const incrementWindow = async (collection, key, now, windowMs) => {
    const window = Math.floor(now / windowMs);
    const id = createHash("sha256").update(`${key}:${window}`).digest("hex");
    const expiresAt = new Date((window + 2) * windowMs);
    const update = { $inc: { count: 1 }, $setOnInsert: { expiresAt } };
    let result;
    try {
        result = await collection.findOneAndUpdate(
            { _id: id },
            update,
            { upsert: true, returnDocument: "after", includeResultMetadata: false },
        );
    } catch (error) {
        if (error.code !== 11000) throw error;
        result = await collection.findOneAndUpdate(
            { _id: id },
            { $inc: { count: 1 } },
            { returnDocument: "after", includeResultMetadata: false },
        );
    }
    return result?.count || 1;
};

const createAuthRateLimit = ({
    scope,
    ipLimit,
    accountLimit,
    windowEnv,
    ipLimitEnv,
    accountLimitEnv,
    accountIdentifier,
}) => async (req, res, next) => {
    try {
        const now = Date.now();
        const windowMs = getPositiveInteger(process.env[windowEnv], 15 * 60 * 1000);
        const configuredIpLimit = getPositiveInteger(process.env[ipLimitEnv], ipLimit);
        const configuredAccountLimit = getPositiveInteger(process.env[accountLimitEnv], accountLimit);
        const db = await ConnectDb();
        const collection = db.collection("AuthRateLimits");
        await ensureIndexes(collection);

        const ip = req.ip || req.socket?.remoteAddress || "unknown";
        const accountValue = accountIdentifier
            ? accountIdentifier(req)
            : typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
        const accountKey = accountValue
            ? createHash("sha256").update(String(accountValue).trim().toLowerCase()).digest("hex")
            : null;

        const ipCount = await incrementWindow(
            collection,
            `${scope}:ip:${ip}`,
            now,
            windowMs,
        );
        let accountCount = 0;
        if (accountKey) {
            accountCount = await incrementWindow(
                collection,
                `${scope}:account:${accountKey}`,
                now,
                windowMs,
            );
        }

        if (ipCount > configuredIpLimit || (accountKey && accountCount > configuredAccountLimit)) {
            res.set("Retry-After", String(Math.ceil((windowMs - (now % windowMs)) / 1000)));
            return res.status(429).send({
                success: false,
                message: "Too many requests. Please try again later.",
            });
        }
        return next();
    } catch (error) {
        console.error("Authentication rate limit check failed:", error.name || "Error");
        return res.status(503).send({
            success: false,
            message: "Authentication is temporarily unavailable.",
        });
    }
};

const loginRateLimit = createAuthRateLimit({
    scope: "login",
    ipLimit: 30,
    accountLimit: 10,
    windowEnv: "AUTH_RATE_LIMIT_WINDOW_MS",
    ipLimitEnv: "LOGIN_RATE_LIMIT_IP_MAX",
    accountLimitEnv: "LOGIN_RATE_LIMIT_ACCOUNT_MAX",
});

const passwordResetRequestRateLimit = createAuthRateLimit({
    scope: "password-reset-request",
    ipLimit: 20,
    accountLimit: 5,
    windowEnv: "AUTH_RATE_LIMIT_WINDOW_MS",
    ipLimitEnv: "PASSWORD_RESET_REQUEST_IP_MAX",
    accountLimitEnv: "PASSWORD_RESET_REQUEST_ACCOUNT_MAX",
});

const passwordResetRateLimit = createAuthRateLimit({
    scope: "password-reset",
    ipLimit: 20,
    accountLimit: 10,
    windowEnv: "AUTH_RATE_LIMIT_WINDOW_MS",
    ipLimitEnv: "PASSWORD_RESET_IP_MAX",
    accountLimitEnv: "PASSWORD_RESET_ACCOUNT_MAX",
});

const emailVerificationRequestRateLimit = createAuthRateLimit({
    scope: "email-verification-request",
    ipLimit: 10,
    accountLimit: 3,
    windowEnv: "AUTH_RATE_LIMIT_WINDOW_MS",
    ipLimitEnv: "EMAIL_VERIFICATION_IP_MAX",
    accountLimitEnv: "EMAIL_VERIFICATION_ACCOUNT_MAX",
    accountIdentifier: (req) => req.user?._id || req.body?.email || "",
});

const emailVerificationRateLimit = createAuthRateLimit({
    scope: "email-verification",
    ipLimit: 20,
    accountLimit: 0,
    windowEnv: "AUTH_RATE_LIMIT_WINDOW_MS",
    ipLimitEnv: "EMAIL_VERIFICATION_TOKEN_IP_MAX",
    accountLimitEnv: "EMAIL_VERIFICATION_TOKEN_ACCOUNT_MAX",
});

module.exports = {
    loginRateLimit,
    passwordResetRequestRateLimit,
    passwordResetRateLimit,
    emailVerificationRequestRateLimit,
    emailVerificationRateLimit,
};
