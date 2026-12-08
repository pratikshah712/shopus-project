const assert = require("node:assert/strict");
const test = require("node:test");
const connectDb = require("../config/connectDb");
const { ObjectId } = require("mongodb");

let database;
connectDb.ConnectDb = async () => database;

const {
    ApplyForSeller,
    GetMySellerApplication,
    UpdateSellerApplication,
} = require("./sellerApplications.controller");
const { Authenticate, Authorize } = require("../middleware/auth.middleware");

const response = () => ({
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; },
    json(body) { this.body = body; return this; },
});

test("seller applications always create a pending application for a User without trusting submitted role", async () => {
    let capturedFilter;
    let capturedUpdate;
    database = {
        collection() {
            return {
                async updateOne(filter, update) {
                    capturedFilter = filter;
                    capturedUpdate = update;
                    return { matchedCount: 1, modifiedCount: 1 };
                },
            };
        },
    };
    const result = response();
    const accountId = new ObjectId();
    await ApplyForSeller({
        user: { _id: accountId, role: "User" },
        authAccount: { emailVerified: true },
        body: { shopName: "Shop", address: "Address", role: "Admin", status: "approved" },
    }, result);
    assert.equal(result.statusCode, 201);
    assert.equal(capturedFilter.role, "User");
    assert.equal(capturedUpdate.$set.sellerApplication.status, "pending");
    assert.equal(capturedUpdate.$set.role, undefined);
});

test("seller authorization blocks pending and suspended accounts but preserves legacy sellers", () => {
    const authorizeSeller = Authorize("Seller");
    const cases = [
        [{ role: "Seller", authAccount: { sellerApplication: { status: "pending" } } }, 403],
        [{ role: "Seller", authAccount: { sellerApplication: { status: "suspended" } } }, 403],
        [{ role: "Seller", authAccount: {} }, null],
        [{ role: "Admin", authAccount: {} }, 403],
    ];
    for (const [request, expectedStatus] of cases) {
        let nextCalled = false;
        const result = response();
        authorizeSeller({ ...request, user: { role: request.role, _id: new ObjectId() } }, result, () => { nextCalled = true; });
        if (expectedStatus) assert.equal(result.statusCode, expectedStatus);
        else assert.equal(nextCalled, true);
    }
});

test("Admin approval changes the database role only from a pending application", async () => {
    let capturedFilter;
    let capturedUpdate;
    database = {
        collection() {
            return {
                async updateOne(filter, update) {
                    capturedFilter = filter;
                    capturedUpdate = update;
                    return { matchedCount: 1, modifiedCount: 1 };
                },
            };
        },
    };
    const result = response();
    const userId = new ObjectId();
    await UpdateSellerApplication({
        params: { userId: String(userId) },
        body: { action: "approve" },
        user: { _id: new ObjectId() },
    }, result);
    assert.equal(result.statusCode, 200);
    assert.equal(capturedFilter.role, "User");
    assert.equal(capturedFilter["sellerApplication.status"], "pending");
    assert.equal(capturedUpdate.$set.role, "Seller");
    assert.equal(capturedUpdate.$set["sellerApplication.status"], "approved");
});

test("seller application status is returned for accounts with no application and every lifecycle state", async () => {
    const accountId = new ObjectId();
    const applicationStates = [
        { role: "User", application: null, legacyApprovedSeller: false },
        { role: "User", application: { status: "pending" }, legacyApprovedSeller: false },
        { role: "Seller", application: { status: "approved" }, legacyApprovedSeller: false },
        { role: "User", application: { status: "rejected" }, legacyApprovedSeller: false },
        { role: "Seller", application: { status: "suspended" }, legacyApprovedSeller: false },
    ];

    for (const expected of applicationStates) {
        const account = {
            _id: accountId,
            role: expected.role,
            ...(expected.application ? { sellerApplication: expected.application } : {}),
        };
        database = {
            collection(name) {
                assert.equal(name, "users");
                return {
                    async findOne(filter, options) {
                        assert.equal(String(filter._id), String(accountId));
                        assert.deepEqual(options.projection, { role: 1, sellerApplication: 1 });
                        return account;
                    },
                };
            },
        };

        const result = response();
        await GetMySellerApplication({ user: { _id: accountId } }, result);
        assert.equal(result.statusCode, 200);
        assert.deepEqual(result.body.data, expected);
    }

    database = {
        collection() {
            return {
                async findOne() {
                    return { _id: accountId, role: "Seller" };
                },
            };
        },
    };
    const legacyResult = response();
    await GetMySellerApplication({ user: { _id: accountId } }, legacyResult);
    assert.deepEqual(legacyResult.body.data, {
        role: "Seller",
        application: null,
        legacyApprovedSeller: true,
    });
});

test("seller application status requires authentication", async () => {
    const result = response();
    let nextCalled = false;
    await Authenticate({ headers: {} }, result, () => { nextCalled = true; });
    assert.equal(result.statusCode, 401);
    assert.equal(nextCalled, false);
});

test("the frontend seller-application request matches the mounted GET route", () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const frontend = fs.readFileSync(
        path.resolve(__dirname, "../../../Frontend/shop/src/pages/becomeVendor.jsx"),
        "utf8",
    );
    const usersRoutes = fs.readFileSync(path.join(__dirname, "..", "router", "users.routes.js"), "utf8");
    const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
    assert.match(frontend, /api\.get\("\/users\/seller-application"\)/);
    assert.match(usersRoutes, /router\.get\("\/seller-application",\s*Authenticate,\s*GetMySellerApplication\)/);
    assert.match(app, /app\.use\("\/api\/users",\s*UserRoutes\)/);
});
