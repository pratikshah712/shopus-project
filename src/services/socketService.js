const jwt = require("jsonwebtoken");
const { ObjectId } = require("mongodb");
const { Server } = require("socket.io");
const { ConnectDb } = require("../config/connectDb");
const { getAllowedClientOrigins } = require("../config/clientOrigins");
const { ACCOUNT_ROLES, getAccountAccessError, hasSellerAccess, normalizeRole } = require("../middleware/accountAccess");

let io;
const accountAccessLocks = new Map();

const getSocketAccountId = (token) => {
    const claims = jwt.verify(token, process.env.JWT_SECRET);
    const accountId = claims?._id || claims?.id;
    if (!accountId || !ObjectId.isValid(String(accountId))) {
        const error = new Error("Invalid account");
        error.socketMessage = "Invalid account";
        throw error;
    }
    return String(accountId);
};

const withAccountAccessLock = async (accountId, operation) => {
    const key = String(accountId);
    const previous = accountAccessLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    accountAccessLocks.set(key, queued);
    await previous;
    try {
        return await operation();
    } finally {
        release();
        if (accountAccessLocks.get(key) === queued) accountAccessLocks.delete(key);
    }
};

const getSocketAccountById = async (accountId) => {
    const account = await (await ConnectDb()).collection("users").findOne(
        { _id: new ObjectId(String(accountId)) },
        {
            projection: {
                role: 1,
                sellerApplication: 1,
                deletedAt: 1,
                deleted: 1,
                active: 1,
                suspended: 1,
            },
        },
    );
    const accountAccessError = getAccountAccessError(account);
    if (accountAccessError) {
        if (accountAccessError.disconnectSockets) disconnectAccountSockets(accountId);
        const error = new Error(accountAccessError.message);
        error.socketMessage = "Account is not authorized";
        throw error;
    }

    const role = normalizeRole(account.role);
    if (!ACCOUNT_ROLES.has(role) || (role === "seller" && !hasSellerAccess(account))) {
        disconnectAccountSockets(accountId);
        const error = new Error("Account is not authorized");
        error.socketMessage = "Account is not authorized";
        throw error;
    }
    return { id: String(accountId), role };
};

const getSocketAccount = async (token) => {
    const accountId = getSocketAccountId(token);
    return withAccountAccessLock(accountId, () => getSocketAccountById(accountId));
};

const getSocketRooms = ({ id, role }) => {
    const rooms = [`role:${role}`, `account:${id}`];
    if (role === "seller") rooms.push(`seller:${id}`);
    if (role === "user") rooms.push(`user:${id}`);
    return rooms;
};

const disconnectAccountSockets = (accountId) => {
    if (!io || !accountId || !ObjectId.isValid(String(accountId))) return;
    io.in(`account:${String(accountId)}`).disconnectSockets(true);
};

const createSocketServer = (httpServer) => {
    if (io) return io;

    io = new Server(httpServer, {
        cors: {
            origin: getAllowedClientOrigins(),
            credentials: true,
        },
        maxHttpBufferSize: 64 * 1024,
    });

    io.use(async (socket, next) => {
        const token = socket.handshake.auth?.token;
        if (typeof token !== "string" || !token) {
            return next(new Error("Authentication required"));
        }

        try {
            const accountId = getSocketAccountId(token);
            await withAccountAccessLock(accountId, async () => {
                socket.data.account = await getSocketAccountById(accountId);
            });
            return next();
        } catch (error) {
            console.error("Socket authentication failed:", error.name || "Error");
            return next(new Error("Authentication failed"));
        }
    });

    io.on("connection", (socket) => {
        const accountId = socket.data.account.id;
        withAccountAccessLock(accountId, async () => {
            socket.data.account = await getSocketAccountById(accountId);
            for (const room of getSocketRooms(socket.data.account)) await socket.join(room);
        }).then(() => {
            socket.emit("connection:ready", { role: socket.data.account.role });
        }).catch((error) => {
            console.error("Socket connection authorization failed:", error.name || "Error");
            socket.disconnect(true);
        });
    });

    return io;
};

const emitAccountNotification = (account, notification, unreadCount) => {
    if (!io) return;
    const payload = {
        id: notification._id,
        type: notification.type,
        title: notification.title,
        message: notification.message,
        createdAt: notification.createdAt,
        readAt: notification.readAt,
    };
    io.to(`account:${account.id}`).emit("notification:new", payload);
    io.to(`account:${account.id}`).emit("notification:unread_count", { count: unreadCount });
    if (account.role === "admin") {
        io.to("role:admin").emit("activity:new", payload);
    }
};

const emitUnreadCount = (account, unreadCount) => {
    if (!io) return;
    io.to(`account:${account.id}`).emit("notification:unread_count", { count: unreadCount });
};

module.exports = {
    createSocketServer,
    disconnectAccountSockets,
    emitAccountNotification,
    emitUnreadCount,
    getSocketAccount,
    getSocketRooms,
    withAccountAccessLock,
};
