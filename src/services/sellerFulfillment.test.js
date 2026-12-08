const assert = require("node:assert/strict");
const test = require("node:test");
const { getPreviousFulfillmentStatus, sellerOwnsOrderItem } = require("./sellerFulfillment");

test("seller fulfillment only accepts the next explicit status transition", () => {
    assert.equal(getPreviousFulfillmentStatus("processing"), "placed");
    assert.equal(getPreviousFulfillmentStatus("shipped"), "processing");
    assert.equal(getPreviousFulfillmentStatus("delivered"), "shipped");
    assert.equal(getPreviousFulfillmentStatus("placed"), null);
    assert.equal(getPreviousFulfillmentStatus("cancelled"), null);
});

test("seller item isolation uses recorded ownership and falls back only for legacy items", () => {
    const sellerA = "seller-a";
    const sellerB = "seller-b";
    const productA = "product-a";
    const sellerAProducts = new Set([productA]);

    assert.equal(sellerOwnsOrderItem({ productId: productA, sellerId: sellerA }, sellerA, sellerAProducts), true);
    assert.equal(sellerOwnsOrderItem({ productId: productA, sellerId: sellerB }, sellerA, sellerAProducts), false);
    assert.equal(sellerOwnsOrderItem({ productId: productA }, sellerA, sellerAProducts), true);
    assert.equal(sellerOwnsOrderItem({ productId: "product-b" }, sellerA, sellerAProducts), false);
});
