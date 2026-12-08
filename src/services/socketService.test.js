const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const Module = require("node:module");
const test = require("node:test");
const { ObjectId } = require("mongodb");

process.env.JWT_SECRET = "socket-service-test-secret";
const userId = new ObjectId();
let currentAccount = null;
let nextAccountLookupGate = null;
let nextAccountLookupGateOnCall = null;
let nextAccountUpdateGate = null;
let accountLookupCount = 0;
let socketServer = null;
let inspectSellerRoomDuringUpdate = false;
let sellerRoomPresentDuringUpdate = false;

const makeGate = () => {
    let start;
    let release;
    return {
        started: new Promise((resolve) => { start = resolve; }),
        wait: new Promise((resolve) => { release = resolve; }),
        signalStarted: () => start(),
        release: () => release(),
    };
};

const fakeDb = {
    collection(name) {
        assert.equal(name, "users");
        return {
            async findOne(filter) {
                accountLookupCount += 1;
                const account = String(filter._id) === String(userId) && currentAccount
                    ? {
                        ...currentAccount,
                        ...(currentAccount.sellerApplication
                            ? { sellerApplication: { ...currentAccount.sellerApplication } }
                            : {}),
                    }
                    : null;
                if (nextAccountLookupGate &&
                    (!nextAccountLookupGateOnCall || accountLookupCount === nextAccountLookupGateOnCall)) {
                    const gate = nextAccountLookupGate;
                    nextAccountLookupGate = null;
                    nextAccountLookupGateOnCall = null;
                    gate.signalStarted();
                    await gate.wait;
                }
                return account;
            },
            async updateOne(filter, update) {
                if (!currentAccount || String(filter._id) !== String(userId)) return { matchedCount: 0 };
                if (filter.role && currentAccount.role !== filter.role) return { matchedCount: 0 };
                const requiredStatus = filter["sellerApplication.status"];
                if (requiredStatus && currentAccount.sellerApplication?.status !== requiredStatus) {
                    return { matchedCount: 0 };
                }
                if (nextAccountUpdateGate) {
                    const gate = nextAccountUpdateGate;
                    nextAccountUpdateGate = null;
                    gate.signalStarted();
                    await gate.wait;
                }
                if (inspectSellerRoomDuringUpdate && socketServer) {
                    sellerRoomPresentDuringUpdate = socketServer.of("/").adapter.rooms.has(`seller:${userId}`);
                }
                for (const [path, value] of Object.entries(update.$set || {})) {
                    if (path.startsWith("sellerApplication.")) {
                        const field = path.slice("sellerApplication.".length);
                        currentAccount.sellerApplication = {
                            ...(currentAccount.sellerApplication || {}),
                            [field]: value,
                        };
                    } else {
                        currentAccount[path] = value;
                    }
                }
                for (const path of Object.keys(update.$unset || {})) {
                    if (path.startsWith("sellerApplication.")) {
                        delete currentAccount.sellerApplication[path.slice("sellerApplication.".length)];
                    } else {
                        delete currentAccount[path];
                    }
                }
                return { matchedCount: 1 };
            },
        };
    },
};

const connectDbPath = require.resolve("../config/connectDb");
const connectDbStub = new Module(connectDbPath);
connectDbStub.filename = connectDbPath;
connectDbStub.loaded = true;
connectDbStub.exports = { ConnectDb: async () => fakeDb };
require.cache[connectDbPath] = connectDbStub;

const {
    createSocketServer,
    getSocketAccount,
    getSocketRooms,
} = require("./socketService");
const { UpdateSellerApplication } = require("../controller/sellerApplications.controller");
const { Authenticate } = require("../middleware/auth.middleware");
const token = jwt.sign({ _id: String(userId) }, process.env.JWT_SECRET);

const createResponse = () => ({
    statusCode: null,
    body: null,
    status(code) {
        this.statusCode = code;
        return this;
    },
    send(body) {
        this.body = body;
        return this;
    },
    json(body) {
        this.body = body;
        return this;
    },
});

const startPollingClient = async (origin, socketToken) => {
    const endpoint = `${origin}/socket.io/?EIO=4&transport=polling&t=${Date.now()}`;
    const openPacket = await (await fetch(endpoint)).text();
    assert.match(openPacket, /^0\{/);
    const sid = JSON.parse(openPacket.slice(1)).sid;
    const sessionUrl = `${endpoint}&sid=${encodeURIComponent(sid)}`;
    await fetch(sessionUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: `40${JSON.stringify({ token: socketToken })}`,
    });
    return { packets: [], sessionUrl };
};

const waitForPollingClient = async (client) => {
    const packets = [];
    const deadline = Date.now() + 1_500;
    let ready = false;
    while (!ready && Date.now() < deadline) {
        const batch = (await (await fetch(client.sessionUrl)).text()).split("\x1e");
        packets.push(...batch);
        ready = batch.some((packet) => packet.startsWith(`42["connection:ready"`));
        if (batch.some((packet) => (
            packet.startsWith("44{") || packet.startsWith("41") || packet === "1"
        ))) break;
    }
    if (!ready) {
        await fetch(client.sessionUrl, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=UTF-8" },
            body: "1",
        });
    }
    return {
        accepted: ready,
        packets,
        sessionUrl: client.sessionUrl,
    };
};

const connectPollingClient = async (origin, socketToken) => (
    waitForPollingClient(await startPollingClient(origin, socketToken))
);

const sendPollingPackets = async (client, body) => {
    const response = await fetch(client.sessionUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body,
    });
    return response.text();
};

const waitFor = async (condition, message) => {
    const deadline = Date.now() + 1_000;
    while (!condition()) {
        if (Date.now() >= deadline) assert.fail(message);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
};

test("Socket.IO authentication accepts only current approved Seller accounts", async () => {
    currentAccount = { _id: userId, role: "Seller", sellerApplication: { status: "approved" } };
    assert.deepEqual(await getSocketAccount(token), { id: String(userId), role: "seller" });

    for (const status of ["pending", "rejected", "suspended"]) {
        currentAccount = { ...currentAccount, sellerApplication: { status } };
        await assert.rejects(getSocketAccount(token), /Account is not authorized/);
    }
});

test("Socket.IO authentication preserves ordinary User and Admin roles", async () => {
    currentAccount = { _id: userId, role: "User" };
    assert.deepEqual(await getSocketAccount(token), { id: String(userId), role: "user" });

    currentAccount = { _id: userId, role: "Admin" };
    assert.deepEqual(await getSocketAccount(token), { id: String(userId), role: "admin" });
});

test("Socket.IO authentication rejects missing, deleted, inactive, and unsupported accounts", async () => {
    currentAccount = null;
    await assert.rejects(getSocketAccount(token), (error) => error.socketMessage === "Account is not authorized");

    currentAccount = { _id: userId, role: "User", deletedAt: new Date() };
    await assert.rejects(getSocketAccount(token), (error) => error.socketMessage === "Account is not authorized");

    currentAccount = { _id: userId, role: "User", active: false };
    await assert.rejects(getSocketAccount(token), (error) => error.socketMessage === "Account is not authorized");

    currentAccount = { _id: userId, role: "Unknown" };
    await assert.rejects(getSocketAccount(token), (error) => error.message === "Account is not authorized");
});

test("Socket.IO rooms are limited to the authenticated role and account", () => {
    const userRooms = getSocketRooms({ id: String(userId), role: "user" });
    assert.deepEqual(userRooms, [`role:user`, `account:${userId}`, `user:${userId}`]);
    assert.equal(userRooms.includes("role:admin"), false);
    assert.equal(userRooms.includes(`seller:${userId}`), false);

    const sellerRooms = getSocketRooms({ id: String(userId), role: "seller" });
    assert.deepEqual(sellerRooms, [`role:seller`, `account:${userId}`, `seller:${userId}`]);
});

test("local Socket.IO connections preserve rooms and serialize suspension with room assignment", async (context) => {
    const httpServer = http.createServer();
    const io = createSocketServer(httpServer);
    socketServer = io;
    const disconnects = [];
    let suspendOnNextConnection = null;
    io.prependListener("connection", (socket) => {
        socket.on("disconnect", (reason) => disconnects.push({ id: socket.data.account.id, reason }));
        if (suspendOnNextConnection && socket.data.account.id === String(userId)) {
            const transition = suspendOnNextConnection;
            suspendOnNextConnection = null;
            transition.promise = UpdateSellerApplication({
                params: { userId: String(userId) },
                body: { action: "suspend" },
                user: { _id: new ObjectId() },
            }, transition.response).then(() => transition.complete());
        }
    });
    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    context.after(() => new Promise((resolve) => io.close(resolve)));
    const origin = `http://127.0.0.1:${httpServer.address().port}`;
    const rooms = io.of("/").adapter.rooms;

    currentAccount = { _id: userId, role: "User" };
    const userClient = await connectPollingClient(origin, token);
    assert.equal(userClient.accepted, true);
    assert.equal(rooms.has(`role:user`), true);
    assert.equal(rooms.has(`account:${userId}`), true);
    assert.equal(rooms.has(`role:admin`), false);
    assert.equal(rooms.has(`seller:${userId}`), false);
    await sendPollingPackets(
        userClient,
        `42["join","role:admin"]`,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(rooms.has(`role:admin`), false);
    assert.equal(rooms.has(`seller:${userId}`), false);

    await sendPollingPackets(userClient, "1");
    await waitFor(() => io.of("/").sockets.size === 0, "User test socket did not close");

    currentAccount = { _id: userId, role: "Admin" };
    const adminClient = await connectPollingClient(origin, token);
    assert.equal(adminClient.accepted, true);
    assert.equal(rooms.has("role:admin"), true);
    await sendPollingPackets(adminClient, "1");
    await waitFor(() => io.of("/").sockets.size === 0, "Admin test socket did not close");

    currentAccount = { _id: userId, role: "User" };
    const inactiveUserClient = await connectPollingClient(origin, token);
    assert.equal(inactiveUserClient.accepted, true);
    currentAccount.active = false;
    const inactiveResponse = createResponse();
    await Authenticate({
        headers: { authorization: `Bearer ${token}` },
    }, inactiveResponse, () => assert.fail("Inactive account must not authenticate"));
    assert.equal(inactiveResponse.statusCode, 403);
    await waitFor(() => io.of("/").sockets.size === 0, "Inactive account retained an active socket");

    currentAccount = { _id: userId, role: "User" };
    const deletedUserClient = await connectPollingClient(origin, token);
    assert.equal(deletedUserClient.accepted, true);
    currentAccount = null;
    const deletedResponse = createResponse();
    await Authenticate({
        headers: { authorization: `Bearer ${token}` },
    }, deletedResponse, () => assert.fail("Deleted account must not authenticate"));
    assert.equal(deletedResponse.statusCode, 401);
    await waitFor(() => io.of("/").sockets.size === 0, "Deleted account retained an active socket");

    currentAccount = { _id: userId, role: "Seller", sellerApplication: { status: "approved" } };
    const sellerClient = await connectPollingClient(origin, token);
    assert.equal(sellerClient.accepted, true);
    assert.equal(rooms.has(`seller:${userId}`), true);

    const suspendResponse = createResponse();
    await UpdateSellerApplication({
        params: { userId: String(userId) },
        body: { action: "suspend" },
        user: { _id: new ObjectId() },
    }, suspendResponse);
    assert.equal(suspendResponse.statusCode, 200);
    await waitFor(() => io.of("/").sockets.size === 0, "Suspension did not disconnect its existing socket");
    assert.equal(rooms.has(`seller:${userId}`), false);
    assert.ok(disconnects.some((entry) => entry.id === String(userId)));

    currentAccount = { _id: userId, role: "Seller", sellerApplication: { status: "approved" } };
    let completeSuspension;
    const suspensionCompleted = new Promise((resolve) => { completeSuspension = resolve; });
    const suspensionBeforeRoomAssignment = {
        response: createResponse(),
        complete: completeSuspension,
        promise: null,
    };
    suspendOnNextConnection = suspensionBeforeRoomAssignment;
    const authenticatedBeforeSuspend = connectPollingClient(origin, token);
    await suspensionCompleted;
    const rejectedBeforeRoomAssignment = await authenticatedBeforeSuspend;
    assert.equal(suspensionBeforeRoomAssignment.response.statusCode, 200);
    assert.equal(rejectedBeforeRoomAssignment.accepted, false);
    assert.equal(rooms.has(`seller:${userId}`), false);
    assert.equal(io.of("/").sockets.size, 0);

    currentAccount = { _id: userId, role: "Seller", sellerApplication: { status: "approved" } };
    accountLookupCount = 0;
    const updateGate = makeGate();
    nextAccountUpdateGate = updateGate;
    const raceSuspendResponse = createResponse();
    const raceSuspension = UpdateSellerApplication({
        params: { userId: String(userId) },
        body: { action: "suspend" },
        user: { _id: new ObjectId() },
    }, raceSuspendResponse);
    await updateGate.started;
    const pendingClient = await startPollingClient(origin, token);
    await new Promise((resolve) => setImmediate(resolve));
    updateGate.release();
    await raceSuspension;
    assert.equal(raceSuspendResponse.statusCode, 200);
    const racedClient = await waitForPollingClient(pendingClient);
    assert.equal(racedClient.accepted, false);
    assert.equal(raceSuspendResponse.statusCode, 200);
    assert.equal(rooms.has(`seller:${userId}`), false);
    assert.equal(io.of("/").sockets.size, 0);

    currentAccount = { _id: userId, role: "Seller", sellerApplication: { status: "approved" } };
    accountLookupCount = 0;
    const roomAssignmentGate = makeGate();
    nextAccountLookupGate = roomAssignmentGate;
    nextAccountLookupGateOnCall = 2;
    inspectSellerRoomDuringUpdate = true;
    sellerRoomPresentDuringUpdate = false;
    const finalCheckConnection = connectPollingClient(origin, token);
    await roomAssignmentGate.started;

    let suspensionFinished = false;
    const immediateSuspendResponse = createResponse();
    const immediateSuspension = UpdateSellerApplication({
        params: { userId: String(userId) },
        body: { action: "suspend" },
        user: { _id: new ObjectId() },
    }, immediateSuspendResponse).then(() => { suspensionFinished = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(suspensionFinished, false, "Suspension must wait while the final check and room assignment hold the account lock");

    roomAssignmentGate.release();
    await immediateSuspension;
    await finalCheckConnection;
    inspectSellerRoomDuringUpdate = false;
    assert.equal(immediateSuspendResponse.statusCode, 200);
    assert.equal(sellerRoomPresentDuringUpdate, true);
    await waitFor(() => io.of("/").sockets.size === 0, "Immediate suspension left the Seller socket connected");
    assert.equal(rooms.has(`seller:${userId}`), false);

    currentAccount = { _id: userId, role: "Seller" };
    const legacyClient = await connectPollingClient(origin, token);
    assert.equal(legacyClient.accepted, true);
    assert.equal(rooms.has(`seller:${userId}`), true);
    await sendPollingPackets(legacyClient, "1");
    await waitFor(() => io.of("/").sockets.size === 0, "Legacy Seller test socket did not close");

    for (const invalidAccount of [
        null,
        { _id: userId, role: "User", deletedAt: new Date() },
        { _id: userId, role: "User", active: false },
        { _id: userId, role: "Seller", sellerApplication: { status: "pending" } },
        { _id: userId, role: "Seller", sellerApplication: { status: "rejected" } },
        { _id: userId, role: "Seller", sellerApplication: { status: "suspended" } },
    ]) {
        currentAccount = invalidAccount;
        const rejectedClient = await connectPollingClient(origin, token);
        assert.equal(rejectedClient.accepted, false);
        assert.ok(rejectedClient.packets.some((packet) => packet.startsWith("44{")));
    }
    for (const engineSocket of Object.values(io.engine.clients)) engineSocket.close();
});
