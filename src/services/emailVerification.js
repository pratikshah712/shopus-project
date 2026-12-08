const crypto = require("node:crypto");
const nodemailer = require("nodemailer");

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const getSmtpConfig = () => {
    const host = process.env.SMTP_HOST;
    const port = Number(process.env.SMTP_PORT);
    const user = process.env.SMTP_USER;
    const password = process.env.SMTP_PASSWORD;
    const emailFrom = process.env.EMAIL_FROM;
    const shopUrl = process.env.SHOP_URL;
    return host && port && user && password && emailFrom && shopUrl
        ? { host, port, user, password, emailFrom, shopUrl }
        : null;
};

const ensureEmailVerificationIndexes = (users) => users.createIndex(
    { "emailVerification.tokenHash": 1 },
    {
        unique: true,
        partialFilterExpression: { "emailVerification.tokenHash": { $type: "string" } },
        name: "email_verification_token_hash",
    },
);

const createAndSendVerification = async (users, user) => {
    await ensureEmailVerificationIndexes(users);
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
    const result = await users.updateOne(
        { _id: user._id, emailVerified: { $ne: true } },
        { $set: { emailVerification: { tokenHash, expiresAt } } },
    );
    if (!result.matchedCount) return { sent: false };

    const smtp = getSmtpConfig();
    const shopUrl = smtp?.shopUrl || process.env.SHOP_URL || "http://localhost:5173";
    const verificationUrl = `${shopUrl.replace(/\/+$/, "")}/verify-email?token=${encodeURIComponent(token)}`;
    if (!smtp) {
        if (process.env.NODE_ENV === "production") {
            const error = new Error("Email verification email is not configured");
            error.code = "SMTP_NOT_CONFIGURED";
            throw error;
        }
        return { sent: false, developmentVerificationUrl: verificationUrl };
    }

    try {
        const transporter = nodemailer.createTransport({
            host: smtp.host,
            port: smtp.port,
            secure: smtp.port === 465,
            auth: { user: smtp.user, pass: smtp.password },
        });
        await transporter.sendMail({
            from: smtp.emailFrom,
            to: user.email,
            subject: "Verify your ShopUs email address",
            text: `Verify your email address within 24 hours: ${verificationUrl}`,
            html: `<p>Verify your email address within 24 hours:</p><p><a href="${verificationUrl}">Verify email</a></p>`,
        });
        return { sent: true };
    } catch (error) {
        await users.updateOne(
            { _id: user._id, "emailVerification.tokenHash": tokenHash },
            { $unset: { emailVerification: "" } },
        );
        throw error;
    }
};

const verifyEmailToken = async (users, token) => {
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/i.test(token)) return false;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const result = await users.updateOne(
        {
            emailVerified: { $ne: true },
            "emailVerification.tokenHash": tokenHash,
            "emailVerification.expiresAt": { $gt: new Date() },
        },
        {
            $set: { emailVerified: true, emailVerifiedAt: new Date() },
            $unset: { emailVerification: "" },
        },
    );
    return result.modifiedCount === 1;
};

module.exports = { createAndSendVerification, verifyEmailToken };
