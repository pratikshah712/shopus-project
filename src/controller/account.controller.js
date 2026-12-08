const crypto = require("crypto");
const bcrypt = require("bcrypt");
const nodemailer = require("nodemailer");
const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");
const { createAndSendVerification, verifyEmailToken } = require("../services/emailVerification");

const getSmtpConfig = () => {
    const host = process.env.SMTP_HOST;
    const port = Number(process.env.SMTP_PORT);
    const user = process.env.SMTP_USER;
    const password = process.env.SMTP_PASSWORD;
    const emailFrom = process.env.EMAIL_FROM;
    const shopUrl = process.env.SHOP_URL;

    if (!host || !port || !user || !password || !emailFrom || !shopUrl) {
        return null;
    }

    return { host, port, user, password, emailFrom, shopUrl };
};

const sendPasswordResetEmail = async (email, token) => {
    const smtp = getSmtpConfig();
    if (!smtp) {
        const error = new Error("Password reset email is not configured");
        error.code = "SMTP_NOT_CONFIGURED";
        throw error;
    }

    const transporter = nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.port === 465,
        auth: { user: smtp.user, pass: smtp.password },
    });
    const resetUrl = `${smtp.shopUrl.replace(/\/+$/, "")}/reset-password?token=${encodeURIComponent(token)}`;
    await transporter.sendMail({
        from: smtp.emailFrom,
        to: email,
        subject: "Reset your Shopus password",
        text: `Use this link to reset your password. It expires in 30 minutes: ${resetUrl}`,
        html: `<p>Use this link to reset your password. It expires in 30 minutes:</p><p><a href="${resetUrl}">Reset password</a></p>`,
    });
};

const isSmtpConfigured = () => Boolean(getSmtpConfig());

const getPasswordResetUrl = (token) => {
    const shopUrl = process.env.SHOP_URL || (process.env.NODE_ENV === "production" ? "" : "http://localhost:5173");
    return `${shopUrl.replace(/\/+$/, "")}/reset-password?token=${encodeURIComponent(token)}`;
};

const RequestPasswordReset = async (req, res) => {
    try {
        const smtpConfigured = isSmtpConfigured();
        if (!smtpConfigured && process.env.NODE_ENV === "production") {
            return res.status(503).send({ success: false, message: "Password recovery email is not configured on the server" });
        }
        const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).send({ success: false, message: "Enter a valid email address" });
        }
        const users = (await ConnectDb()).collection("users");
        const user = await users.findOne({ email }, { projection: { _id: 1, email: 1 } });
        let developmentResetUrl = "";
        if (user) {
            const token = crypto.randomBytes(32).toString("hex");
            const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
            await users.updateOne(
                { _id: user._id },
                { $set: { passwordReset: { tokenHash, expiresAt: new Date(Date.now() + 30 * 60 * 1000) } } }
            );
            if (smtpConfigured) {
                try {
                    await sendPasswordResetEmail(user.email, token);
                } catch (error) {
                    await users.updateOne(
                        { _id: user._id, "passwordReset.tokenHash": tokenHash },
                        { $unset: { passwordReset: "" } }
                    );
                    throw error;
                }
            } else {
                developmentResetUrl = getPasswordResetUrl(token);
            }
        }
        return res.status(200).send({
            success: true,
            message: smtpConfigured
                ? "If that email is registered, a password reset link has been sent."
                : "If that email is registered, a password reset link is available below.",
            ...(developmentResetUrl ? { developmentResetUrl } : {}),
        });
    } catch (error) {
        if (error.code === "SMTP_NOT_CONFIGURED") {
            return res.status(503).send({ success: false, message: "Password recovery email is not configured on the server" });
        }
        console.error("Failed to request password reset:", error.message);
        return res.status(500).send({ success: false, message: "Unable to request a password reset" });
    }
};

const ResetPassword = async (req, res) => {
    try {
        const token = typeof req.body.token === "string" ? req.body.token : "";
        const password = typeof req.body.password === "string" ? req.body.password : "";
        if (!/^[a-f0-9]{64}$/i.test(token) || password.length < 8 || password.length > 128) {
            return res.status(400).send({ success: false, message: "Provide a valid reset link and a password of at least 8 characters" });
        }
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const securePassword = await bcrypt.hash(password, 10);
        const result = await (await ConnectDb()).collection("users").updateOne(
            { "passwordReset.tokenHash": tokenHash, "passwordReset.expiresAt": { $gt: new Date() } },
            { $set: { password: securePassword }, $unset: { passwordReset: "" } }
        );
        if (!result.modifiedCount) {
            return res.status(400).send({ success: false, message: "This password reset link is invalid or expired" });
        }
        return res.status(200).send({ success: true, message: "Password reset successfully. Please sign in." });
    } catch (error) {
        console.error("Failed to reset password:", error.message);
        return res.status(500).send({ success: false, message: "Unable to reset password" });
    }
};

const VerifyEmail = async (req, res) => {
    try {
        const users = (await ConnectDb()).collection("users");
        const verified = await verifyEmailToken(users, req.body?.token);
        if (!verified) {
            return res.status(400).send({ success: false, message: "This verification link is invalid, expired, or already used" });
        }
        return res.status(200).send({ success: true, message: "Email address verified successfully" });
    } catch (error) {
        console.error("Failed to verify email:", error.name || "Error");
        return res.status(500).send({ success: false, message: "Unable to verify email address" });
    }
};

const RequestEmailVerification = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        const users = (await ConnectDb()).collection("users");
        const user = await users.findOne(
            { _id: new ObjectId(String(userId)) },
            { projection: { _id: 1, email: 1, emailVerified: 1 } },
        );
        let verification = null;
        if (!user || user.emailVerified !== true) {
            if (user) verification = await createAndSendVerification(users, user);
        }
        return res.status(200).send({
            success: true,
            message: "If email verification is needed, a verification message has been sent.",
            ...(verification?.developmentVerificationUrl ? { developmentVerificationUrl: verification.developmentVerificationUrl } : {}),
        });
    } catch (error) {
        if (error.code === "SMTP_NOT_CONFIGURED") {
            return res.status(503).send({ success: false, message: "Email verification is not configured on the server" });
        }
        console.error("Failed to request email verification:", error.name || "Error");
        return res.status(500).send({ success: false, message: "Unable to request email verification" });
    }
};

const normalizeAddress = (body) => {
    const fields = ["label", "recipient", "phone", "country", "address", "city", "state", "postalCode"];
    const address = Object.fromEntries(fields.map((field) => [field, String(body[field] || "").trim()]));
    if (fields.some((field) => !address[field]) || fields.some((field) => address[field].length > 200)) return null;
    return address;
};

const GetAddresses = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        if (!ObjectId.isValid(String(userId || ""))) return res.status(401).send({ success: false, message: "Please login" });
        const user = await (await ConnectDb()).collection("users").findOne(
            { _id: new ObjectId(userId.toString()) },
            { projection: { addresses: 1 } }
        );
        return res.status(200).send({ success: true, data: user?.addresses || [] });
    } catch (error) {
        console.error("Failed to fetch saved addresses:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch addresses" });
    }
};

const AddAddress = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        const address = normalizeAddress(req.body);
        if (!ObjectId.isValid(String(userId || ""))) return res.status(401).send({ success: false, message: "Please login" });
        if (!address) return res.status(400).send({ success: false, message: "Complete all address fields (maximum 200 characters each)" });
        const users = (await ConnectDb()).collection("users");
        const objectUserId = new ObjectId(userId.toString());
        if (req.body.isDefault) await users.updateOne(
            { _id: objectUserId, addresses: { $exists: true } },
            { $set: { "addresses.$[].isDefault": false } }
        );
        address._id = new ObjectId();
        address.isDefault = Boolean(req.body.isDefault);
        await users.updateOne({ _id: objectUserId }, { $push: { addresses: address } });
        return res.status(201).send({ success: true, data: address });
    } catch (error) {
        console.error("Failed to save address:", error.message);
        return res.status(500).send({ success: false, message: "Unable to save address" });
    }
};

const UpdateAddress = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        const { addressId } = req.params;
        const address = normalizeAddress(req.body);
        if (!ObjectId.isValid(String(userId || "")) || !ObjectId.isValid(addressId)) {
            return res.status(400).send({ success: false, message: "Valid user and address are required" });
        }
        if (!address) return res.status(400).send({ success: false, message: "Complete all address fields (maximum 200 characters each)" });
        const users = (await ConnectDb()).collection("users");
        const objectUserId = new ObjectId(userId.toString());
        const objectAddressId = new ObjectId(addressId);
        const user = await users.findOne({ _id: objectUserId, "addresses._id": objectAddressId }, { projection: { _id: 1 } });
        if (!user) return res.status(404).send({ success: false, message: "Address not found" });
        if (req.body.isDefault) await users.updateOne(
            { _id: objectUserId, addresses: { $exists: true } },
            { $set: { "addresses.$[].isDefault": false } }
        );
        const setFields = Object.fromEntries(Object.entries({ ...address, isDefault: Boolean(req.body.isDefault) }).map(
            ([key, value]) => [`addresses.$.${key}`, value]
        ));
        await users.updateOne(
            { _id: objectUserId, "addresses._id": objectAddressId },
            { $set: setFields }
        );
        return res.status(200).send({ success: true, message: "Address updated" });
    } catch (error) {
        console.error("Failed to update saved address:", error.message);
        return res.status(500).send({ success: false, message: "Unable to update address" });
    }
};

const DeleteAddress = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        const { addressId } = req.params;
        if (!ObjectId.isValid(String(userId || "")) || !ObjectId.isValid(addressId)) {
            return res.status(400).send({ success: false, message: "Valid user and address are required" });
        }
        const result = await (await ConnectDb()).collection("users").updateOne(
            { _id: new ObjectId(userId.toString()) },
            { $pull: { addresses: { _id: new ObjectId(addressId) } } }
        );
        if (!result.modifiedCount) return res.status(404).send({ success: false, message: "Address not found" });
        return res.status(200).send({ success: true, message: "Address deleted" });
    } catch (error) {
        console.error("Failed to delete saved address:", error.message);
        return res.status(500).send({ success: false, message: "Unable to delete address" });
    }
};

module.exports = {
    RequestPasswordReset,
    ResetPassword,
    VerifyEmail,
    RequestEmailVerification,
    GetAddresses,
    AddAddress,
    UpdateAddress,
    DeleteAddress,
};
