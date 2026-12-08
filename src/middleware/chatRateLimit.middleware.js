const { createHash } = require("crypto");
const { ConnectDb } = require("../config/connectDb");

const getPositiveInteger = (value, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

let indexesPromise;

const ensureRateLimitIndexes = (collection) => {
    if (!indexesPromise) {
        indexesPromise = collection.createIndex(
            { expiresAt: 1 },
            { expireAfterSeconds: 0, name: "chat_rate_limit_expiry" },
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
    const filter = { _id: id };
    const update = { $inc: { count: 1 }, $setOnInsert: { expiresAt } };
    let result;
    try {
        result = await collection.findOneAndUpdate(
            filter,
            update,
            { upsert: true, returnDocument: "after", includeResultMetadata: false },
        );
    } catch (error) {
        if (error.code !== 11000) throw error;
        result = await collection.findOneAndUpdate(
            filter,
            { $inc: { count: 1 } },
            { returnDocument: "after", includeResultMetadata: false },
        );
    }
    if (!result || !Number.isInteger(result.count)) {
        throw new Error("Chat rate limit counter could not be updated.");
    }
    return result.count;
};

const createChatRateLimit = ({ scope, userLimitEnv, ipLimitEnv, defaultUserLimit, defaultIpLimit }) => async (req, res, next) => {
    try {
        const now = Date.now();
        const windowMs = getPositiveInteger(process.env.CHAT_RATE_LIMIT_WINDOW_MS, 60_000);
        const configuredUserLimit = getPositiveInteger(process.env[userLimitEnv], defaultUserLimit);
        const configuredIpLimit = getPositiveInteger(process.env[ipLimitEnv], defaultIpLimit);
        const db = await ConnectDb();
        const collection = db.collection("ChatRateLimits");
        await ensureRateLimitIndexes(collection);

        const userKey = `${scope}:user:${req.chatAccount.id.toString()}`;
        const ipKey = `${scope}:ip:${req.ip || req.socket.remoteAddress || "unknown"}`;
        const [userCount, ipCount] = await Promise.all([
            incrementWindow(collection, userKey, now, windowMs),
            incrementWindow(collection, ipKey, now, windowMs),
        ]);

        if (userCount > configuredUserLimit || ipCount > configuredIpLimit) {
            res.set("Retry-After", String(Math.ceil((windowMs - (now % windowMs)) / 1000)));
            return res.status(429).send({
                success: false,
                message: "Too many assistant requests. Please try again shortly.",
            });
        }

        return next();
    } catch (error) {
        console.error("Chat rate limit check failed:", error.name || "Error");
        return res.status(503).send({ success: false, message: "Shopus Assistant is temporarily unavailable." });
    }
};

const chatRateLimit = createChatRateLimit({
    scope: "message",
    userLimitEnv: "CHAT_RATE_LIMIT_USER_MAX",
    ipLimitEnv: "CHAT_RATE_LIMIT_IP_MAX",
    defaultUserLimit: 20,
    defaultIpLimit: 60,
});
const chatHistoryRateLimit = createChatRateLimit({
    scope: "history",
    userLimitEnv: "CHAT_HISTORY_RATE_LIMIT_USER_MAX",
    ipLimitEnv: "CHAT_HISTORY_RATE_LIMIT_IP_MAX",
    defaultUserLimit: 120,
    defaultIpLimit: 240,
});

module.exports = { chatRateLimit, chatHistoryRateLimit };
