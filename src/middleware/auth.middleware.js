 
const jwt = require("jsonwebtoken");
const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");
const { disconnectAccountSockets, withAccountAccessLock } = require("../services/socketService");
const { getAccountAccessError, normalizeRole, hasSellerAccess } = require("./accountAccess");
require("dotenv").config();

const JWT_SECRET = process.env.JWT_SECRET;


// ==========================================
// AUTHENTICATE
// ==========================================

const Authenticate = async (req, res, next) => {
    try {
        const authHeader = req.headers["authorization"];
        if (!authHeader) {
            return res.status(401).json({
                status: false,
                message: "Unauthorized access: Header not provided",
            });
        }
        const token = typeof authHeader === "string"
            ? authHeader.match(/^Bearer\s+(\S+)$/i)?.[1]
            : null;
        if (!token) {
            return res.status(401).json({
                status: false,
                message: "Unauthorized access: Token not provided",
            });
        }
        let data;
        try {
            data = jwt.verify(token, JWT_SECRET);
        } catch (_error) {
            return res.status(401).json({
                status: false,
                message: "Unauthorized access: Invalid or expired token",
            });
        }

        const accountId = data?._id || data?.id;
        if (!accountId || !ObjectId.isValid(String(accountId))) {
            return res.status(401).json({
                status: false,
                message: "Unauthorized access: Invalid account",
            });
        }

        let account;
        try {
            const db = await ConnectDb();
            account = await db.collection("users").findOne(
                { _id: new ObjectId(String(accountId)) },
                {
                    projection: {
                        password: 0,
                        passwordReset: 0,
                        addresses: 0,
                    },
                },
            );
        } catch (error) {
            console.error("Account validation database failure:", error.name || "Error");
            return res.status(503).json({
                status: false,
                message: "Authentication is temporarily unavailable",
            });
        }

        const accountAccessError = getAccountAccessError(account);
        if (accountAccessError) {
            if (accountAccessError.disconnectSockets) {
                await withAccountAccessLock(account?._id || accountId, async () => {
                    disconnectAccountSockets(account?._id || accountId);
                });
            }
            return res.status(accountAccessError.statusCode).json({
                status: false,
                message: accountAccessError.message,
            });
        }

        const role = String(account.role || "").trim();
        req.user = {
            ...data,
            _id: account._id,
            username: account.username,
            email: account.email,
            profile: account.profile,
            phone: account.phone,
            role,
        };
        req.authAccount = account;
        return next();
    } catch (error) {
        console.error("Authentication Error:", error.name || "Error");

        return res.status(401).json({
            status: false,
            message: "Unauthorized access: Token is expired or invalid",
        });
    }
};


// ==========================================
// AUTHORIZE
// ==========================================

const Authorize = (...roles) => {

    return (req, res, next) => {

        // Check if user is authenticated
        if (!req.user) {
            return res.status(401).json({
                status: false,
                message: "User is not authenticated",
            });
        }

        // Check user role
        const userRole = String(req.user.role || "").toLowerCase();
        if (!roles.some((role) => String(role).toLowerCase() === userRole)) {
            return res.status(403).json({
                status: false,
                message: "Access Denied",
            });
        }
        if (userRole === "seller" &&
            roles.some((role) => normalizeRole(role) === "seller") &&
            !hasSellerAccess(req.authAccount)) {
            disconnectAccountSockets(req.user._id || req.user.id);
            return res.status(403).json({
                status: false,
                message: "Seller access is not approved",
            });
        }

        // Role is allowed
        next();
    };
};

const RequireVerifiedEmail = (req, res, next) => {
    if (req.authAccount?.emailVerified === false) {
        return res.status(403).json({
            status: false,
            message: "Verify your email address to continue",
            code: "EMAIL_VERIFICATION_REQUIRED",
        });
    }
    return next();
};


// ==========================================
// EXPORT
// ==========================================

module.exports = {
    Authenticate,
    Authorize,
    RequireVerifiedEmail,
    getAccountAccessError,
    hasSellerAccess,
};
 
 