const assert = require("node:assert/strict");
const test = require("node:test");
const { ObjectId } = require("mongodb");
const { buildCODOrderItems, checkoutFingerprint } = require("./codCheckout");

const productId = new ObjectId("65f000000000000000000001");
const reservedItem = { productId, price: 1, total: 2, quantity: 2, stockReserved: true };

test("COD checkout calculates item prices from product records, not cart prices", () => {
    const { orderItems, totalPaise } = buildCODOrderItems(
        [reservedItem],
        [{ _id: productId, name: "Test item", price: 17.35, qty: 0 }],
    );

    assert.equal(orderItems[0].price, 17.35);
    assert.equal(orderItems[0].total, 34.7);
    assert.equal(totalPaise, 3470);
});

test("COD checkout rejects unavailable products and invalid stock reservations", () => {
    assert.throws(
        () => buildCODOrderItems([reservedItem], []),
        (error) => error.status === 409,
    );
    assert.throws(
        () => buildCODOrderItems([reservedItem], [{ _id: productId, price: 10, qty: -1 }]),
        (error) => error.status === 409,
    );
    assert.throws(
        () => buildCODOrderItems([{ ...reservedItem, stockReserved: false }], [
            { _id: productId, price: 10, qty: 2 },
        ]),
        (error) => error.status === 409,
    );
    assert.throws(
        () => buildCODOrderItems([reservedItem], [
            { _id: productId, price: 10, qty: 2, moderationStatus: "pending" },
        ]),
        (error) => error.status === 409,
    );
});

test("COD checkout rejects a cart reservation already released back into stock", () => {
    assert.throws(
        () => buildCODOrderItems(
            [reservedItem],
            [{
                _id: productId,
                price: 10,
                qty: 2,
                cartRestorationIds: ["cart-id:3:delete:65f000000000000000000001"],
            }],
            { cartId: "cart-id", cartRevision: 3 },
        ),
        (error) => error.status === 409,
    );
});

test("checkout fingerprint is stable for equivalent object key order and binds changed requests", () => {
    const items = [reservedItem];
    const first = checkoutFingerprint(items, { firstName: "A", lastName: "B" }, { city: "Delhi", zip: "1" });
    const equivalent = checkoutFingerprint(items, { lastName: "B", firstName: "A" }, { zip: "1", city: "Delhi" });
    const changed = checkoutFingerprint([{ ...reservedItem, quantity: 3 }], { firstName: "A", lastName: "B" }, { city: "Delhi", zip: "1" });

    assert.equal(first, equivalent);
    assert.notEqual(first, changed);
});
