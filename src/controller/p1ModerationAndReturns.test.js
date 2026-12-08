const assert = require("node:assert/strict");
const test = require("node:test");
const { ObjectId } = require("mongodb");
const connectDb = require("../config/connectDb");

let database;
connectDb.ConnectDb = async () => database;

const { AddToCart } = require("./AddToCart.controller");
const {
    GetSellerReturnRequests,
    CreateReturnRequest,
    UpdateAdminReturnRequest,
} = require("./returnRequests.controller");

const response = () => ({
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; },
});

test("pending seller products cannot be reserved into a customer cart", async () => {
    const userId = new ObjectId();
    const productId = new ObjectId();
    let stockReservationAttempted = false;
    let cartQueried = false;
    database = {
        collection(name) {
            if (name === "Products") {
                return {
                    async findOne() {
                        return { _id: productId, qty: 3, price: 10, moderationStatus: "pending" };
                    },
                    async updateOne() {
                        stockReservationAttempted = true;
                        return { matchedCount: 1, modifiedCount: 1 };
                    },
                };
            }
            if (name === "Cart") {
                return {
                    async findOne() { cartQueried = true; return null; },
                    async insertOne() { cartQueried = true; },
                    async updateOne() { cartQueried = true; },
                };
            }
            throw new Error("Cart must not be accessed for a pending product");
        },
    };
    const result = response();
    await AddToCart({
        user: { _id: userId },
        body: { productId: String(productId), quantity: 1 },
    }, result);
    assert.equal(result.statusCode, 404);
    assert.equal(stockReservationAttempted, false);
    assert.equal(cartQueried, false);
});

test("seller return request queries are scoped to the authenticated seller ID", async () => {
    let sellerFilter;
    const sellerId = new ObjectId();
    database = {
        collection(name) {
            if (name === "ReturnRequests") {
                return {
                    async createIndex() {},
                    find(filter) {
                        sellerFilter = filter;
                        return {
                            sort() { return this; },
                            limit() { return this; },
                            async toArray() { return []; },
                        };
                    },
                };
            }
            throw new Error(`Unexpected collection: ${name}`);
        },
    };
    const result = response();
    await GetSellerReturnRequests({ user: { _id: sellerId } }, result);
    assert.equal(result.statusCode, 200);
    assert.equal(sellerFilter.sellerIds, String(sellerId));
});

test("return request ownership is enforced in the atomic order claim", async () => {
    const userId = new ObjectId();
    const orderId = new ObjectId();
    const productId = new ObjectId();
    let claimFilter;
    let insertAttempted = false;
    database = {
        collection(name) {
            if (name === "Orders") {
                return {
                    async findOneAndUpdate(filter) {
                        claimFilter = filter;
                        return null;
                    },
                    async findOne() { return null; },
                    async updateOne() { return { matchedCount: 0, modifiedCount: 0 }; },
                };
            }
            if (name === "ReturnRequests") {
                return {
                    async createIndex() {},
                    async insertOne() {
                        insertAttempted = true;
                        return { insertedId: new ObjectId() };
                    },
                };
            }
            throw new Error(`Unexpected collection: ${name}`);
        },
    };
    const result = response();
    await CreateReturnRequest({
        user: { _id: userId },
        body: {
            orderId: String(orderId),
            productId: String(productId),
            quantity: 1,
            kind: "refund",
            reason: "Damaged",
        },
    }, result);
    assert.equal(result.statusCode, 404);
    assert.equal(String(claimFilter.userId), String(userId));
    assert.equal(insertAttempted, false);
});

test("duplicate Admin processing loses the pending-state compare-and-set claim", async () => {
    let updateFilter;
    const requestId = new ObjectId();
    database = {
        collection(name) {
            if (name === "ReturnRequests") {
                return {
                    async findOne() {
                        return { _id: requestId, status: "pending", paymentMethod: "cod", kind: "refund" };
                    },
                    async updateOne(filter) {
                        updateFilter = filter;
                        return { matchedCount: 0, modifiedCount: 0 };
                    },
                };
            }
            throw new Error(`Unexpected collection: ${name}`);
        },
    };
    const result = response();
    await UpdateAdminReturnRequest({
        params: { id: String(requestId) },
        body: { action: "approve" },
        user: { _id: new ObjectId() },
    }, result);
    assert.equal(result.statusCode, 409);
    assert.equal(updateFilter.status, "pending");
});

test("seller routes expose request reads but no refund-request mutation endpoint", () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const routes = fs.readFileSync(path.join(__dirname, "..", "router", "order.routes.js"), "utf8");
    assert.match(routes, /get\("\/seller\/return-requests",\s*Authenticate,\s*Authorize\("Seller"\)/);
    assert.doesNotMatch(routes, /patch\("\/seller\/return-requests/);
    assert.match(routes, /patch\("\/admin\/return-requests\/:id",\s*Authenticate,\s*Authorize\("Admin"\)/);
});
