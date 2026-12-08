const assert = require("node:assert/strict");
const test = require("node:test");
const jwt = require("jsonwebtoken");
const fs = require("node:fs");
const path = require("node:path");

process.env.JWT_SECRET = "p0-test-secret";

const { Authenticate } = require("./auth.middleware");

const makeResponse = () => ({
    statusCode: 200,
    body: null,
    status(code) {
        this.statusCode = code;
        return this;
    },
    json(body) {
        this.body = body;
        return this;
    },
    send(body) {
        this.body = body;
        return this;
    },
});

test("authentication middleware rejects an invalid JWT without database access", async () => {
    const req = { headers: { authorization: "Bearer invalid-token" } };
    const res = makeResponse();
    let nextCalled = false;
    await Authenticate(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.match(res.body.message, /Invalid or expired token/i);
});

test("authentication middleware rejects an expired JWT", async () => {
    const expiredToken = jwt.sign(
        { _id: "65f000000000000000000001", role: "Admin" },
        process.env.JWT_SECRET,
        { expiresIn: -1 },
    );
    const req = { headers: { authorization: `Bearer ${expiredToken}` } };
    const res = makeResponse();
    await Authenticate(req, res, () => {});
    assert.equal(res.statusCode, 401);
    assert.match(res.body.message, /Invalid or expired token/i);
});

test("brand and category mutation routes do not authorize sellers", () => {
    const root = path.resolve(__dirname, "..");
    const brands = fs.readFileSync(path.join(root, "router", "brands.routes.js"), "utf8");
    const categories = fs.readFileSync(path.join(root, "router", "category.routes.js"), "utf8");
    assert.doesNotMatch(brands, /addBrands[\s\S]*Authorize\("Seller"/);
    assert.doesNotMatch(brands, /deleteBrands[\s\S]*Authorize\("Seller"/);
    assert.doesNotMatch(categories, /addCategory[\s\S]*Authorize\("Seller"/);
    assert.doesNotMatch(categories, /deleteCategory[\s\S]*Authorize\("Seller"/);
});

test("COD, seller and cancellation routes are registered", () => {
    const root = path.resolve(__dirname, "..");
    const routes = fs.readFileSync(path.join(root, "router", "order.routes.js"), "utf8");
    assert.match(routes, /customer\/:orderId\/cancel/);
    assert.match(routes, /admin\/:orderId\/cancel/);
    assert.match(routes, /seller/);
    assert.match(routes, /seller\/:orderId\/items\/:productId\/status/);
});
