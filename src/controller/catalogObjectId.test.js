const assert = require("node:assert/strict");
const test = require("node:test");
const connectDb = require("../config/connectDb");

let database;
connectDb.ConnectDb = async () => database;

const { DeleteBrands, updateBrand } = require("./brand.controller");
const { DeleteCategory, Updatecategory } = require("./category.controller");

const response = () => ({
    statusCode: 200,
    body: null,
    status(code) {
        this.statusCode = code;
        return this;
    },
    send(body) {
        this.body = body;
        return this;
    },
});

test("malformed brand and category IDs return HTTP 400 before database operations", async () => {
    let databaseCalls = 0;
    database = {
        collection() {
            databaseCalls += 1;
            throw new Error("database must not be used for malformed IDs");
        },
    };
    const invalidBrandDelete = response();
    const invalidBrandUpdate = response();
    const invalidCategoryDelete = response();
    const invalidCategoryUpdate = response();

    await DeleteBrands({ params: { BrandId: "not-an-object-id" } }, invalidBrandDelete);
    await updateBrand({ params: { _id: "not-an-object-id" }, body: {} }, invalidBrandUpdate);
    await DeleteCategory({ params: { _id: "not-an-object-id" } }, invalidCategoryDelete);
    await Updatecategory({ params: { _id: "not-an-object-id" }, body: {} }, invalidCategoryUpdate);

    for (const result of [invalidBrandDelete, invalidBrandUpdate, invalidCategoryDelete, invalidCategoryUpdate]) {
        assert.equal(result.statusCode, 400);
    }
    assert.equal(databaseCalls, 0);
});

test("valid but nonexistent brand and category IDs return HTTP 404", async () => {
    database = {
        collection() {
            return {
                async deleteOne() { return { acknowledged: true, deletedCount: 0 }; },
                async updateOne() { return { matchedCount: 0, modifiedCount: 0 }; },
            };
        },
    };
    const brandDelete = response();
    const brandUpdate = response();
    const categoryDelete = response();
    const categoryUpdate = response();
    const validId = "65f000000000000000000001";

    await DeleteBrands({ params: { BrandId: validId } }, brandDelete);
    await updateBrand({ params: { _id: validId }, body: { BrandName: "Brand", imgUrl: "https://example.com/image.png" } }, brandUpdate);
    await DeleteCategory({ params: { _id: validId } }, categoryDelete);
    await Updatecategory({ params: { _id: validId }, body: {} }, categoryUpdate);

    for (const result of [brandDelete, brandUpdate, categoryDelete, categoryUpdate]) {
        assert.equal(result.statusCode, 404);
    }
});
