const ACCOUNT_ROLES = new Set(["user", "seller", "admin"]);

const normalizeRole = (role) => String(role || "").trim().toLowerCase();

const getAccountAccessError = (account) => {
    if (!account) {
        return {
            statusCode: 401,
            message: "Unauthorized access: Account no longer exists",
            disconnectSockets: true,
        };
    }
    if (account.deletedAt || account.deleted === true) {
        return { statusCode: 401, message: "Unauthorized access: Account is unavailable", disconnectSockets: true };
    }
    if (account.active === false || account.suspended === true) {
        return { statusCode: 403, message: "Account access is suspended", disconnectSockets: true };
    }
    if (!String(account.role || "").trim()) {
        return { statusCode: 403, message: "Account does not have a valid role" };
    }
    return null;
};

const hasSellerAccess = (account) => Boolean(account) && (
    !account.sellerApplication || account.sellerApplication.status === "approved"
);

module.exports = {
    ACCOUNT_ROLES,
    getAccountAccessError,
    hasSellerAccess,
    normalizeRole,
};
