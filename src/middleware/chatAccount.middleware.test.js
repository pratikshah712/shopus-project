const assert = require("node:assert/strict");
const test = require("node:test");
const { ObjectId } = require("mongodb");
const { loadChatAccount } = require("./chatAccount.middleware");

const userId = new ObjectId();

const runMiddleware = async (account) => {
    const req = {
        user: { _id: userId },
        authAccount: account,
    };
    const res = {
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
    };
    let nextCalled = false;
    await loadChatAccount(req, res, () => { nextCalled = true; });
    return { req, res, nextCalled };
};

test("chat account middleware permits an approved Seller", async () => {
    const result = await runMiddleware({
        _id: userId,
        role: "Seller",
        sellerApplication: { status: "approved" },
    });
    assert.equal(result.nextCalled, true);
    assert.equal(result.req.chatAccount.role, "seller");
});

test("chat account middleware denies pending, rejected, and suspended Sellers", async () => {
    for (const status of ["pending", "rejected", "suspended"]) {
        const result = await runMiddleware({
            _id: userId,
            role: "Seller",
            sellerApplication: { status },
        });
        assert.equal(result.nextCalled, false);
        assert.equal(result.res.statusCode, 403);
    }
});

test("chat account middleware preserves normal User and Admin access", async () => {
    for (const role of ["User", "Admin"]) {
        const result = await runMiddleware({ _id: userId, role });
        assert.equal(result.nextCalled, true);
        assert.equal(result.req.chatAccount.role, role.toLowerCase());
    }
});

test("chat account middleware rejects missing and inactive accounts", async () => {
    const missingAccount = await runMiddleware(null);
    assert.equal(missingAccount.res.statusCode, 401);

    const inactiveAccount = await runMiddleware({ _id: userId, role: "User", active: false });
    assert.equal(inactiveAccount.res.statusCode, 403);
});
