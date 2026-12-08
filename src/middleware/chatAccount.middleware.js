const { ObjectId } = require("mongodb");
const { ACCOUNT_ROLES, getAccountAccessError, hasSellerAccess, normalizeRole } = require("./accountAccess");
const { disconnectAccountSockets } = require("../services/socketService");

const loadChatAccount = async (req, res, next) => {
    const tokenUserId = req.user?._id || req.user?.id;
    if (!tokenUserId || !ObjectId.isValid(String(tokenUserId))) {
        return res.status(401).send({ success: false, message: "Please sign in to use Shopus Assistant." });
    }

    const account = req.authAccount;
    const accountAccessError = getAccountAccessError(account);
    if (accountAccessError) {
        if (accountAccessError.disconnectSockets && account?._id) {
            disconnectAccountSockets(account._id);
        }
        return res.status(accountAccessError.statusCode).send({
            success: false,
            message: accountAccessError.message,
        });
    }
    if (!account._id || String(account._id) !== String(tokenUserId)) {
        return res.status(401).send({ success: false, message: "Please sign in to use Shopus Assistant." });
    }

    const role = normalizeRole(account.role);
    if (!ACCOUNT_ROLES.has(role)) {
        return res.status(403).send({ success: false, message: "Shopus Assistant is not available for this account." });
    }
    if (role === "seller" && !hasSellerAccess(account)) {
        disconnectAccountSockets(account._id);
        return res.status(403).send({ success: false, message: "Seller access is not approved." });
    }

    req.chatAccount = {
        id: new ObjectId(String(account._id)),
        role,
        ...(account.sellerApplication
            ? { sellerApplication: { status: account.sellerApplication.status } }
            : {}),
    };
    return next();
};

module.exports = { loadChatAccount };
