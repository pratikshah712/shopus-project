const { createHash } = require("node:crypto");
const { ObjectId } = require("mongodb");

const canonicalize = (value) => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]),
        );
    }
    return value;
};

const checkoutFingerprint = (cartItems, billing, shipping) => createHash("sha256")
    .update(JSON.stringify(canonicalize({
        items: cartItems.map((item) => ({
            productId: String(item.productId),
            quantity: Number(item.quantity),
        })),
        billing,
        shipping,
    })))
    .digest("hex");

const checkoutDetailsFingerprint = (billing, shipping) => createHash("sha256")
    .update(JSON.stringify(canonicalize({ billing, shipping })))
    .digest("hex");

const buildCODOrderItems = (cartItems, products, { cartId, cartRevision } = {}) => {
    const productsById = new Map(products.map((product) => [String(product._id), product]));
    const orderItems = [];
    let totalPaise = 0;

    for (let index = 0; index < cartItems.length; index += 1) {
        const item = cartItems[index];
        if (!item.productId || !ObjectId.isValid(String(item.productId))) {
            const error = new Error("A cart item is invalid");
            error.status = 400;
            throw error;
        }
        const quantity = Number(item.quantity);
        if (!Number.isSafeInteger(quantity) || quantity < 1) {
            const error = new Error("A cart quantity is invalid");
            error.status = 400;
            throw error;
        }
        const product = productsById.get(String(item.productId));
        if (
            !product ||
            product.isAvailable === false ||
            (product.moderationStatus && product.moderationStatus !== "approved") ||
            item.stockReserved === false
        ) {
            const error = new Error("A product reservation is no longer available");
            error.status = 409;
            throw error;
        }
        if (cartId && Number.isInteger(cartRevision)) {
            const productId = String(item.productId);
            const releasedReservationIds = product.cartRestorationIds || [];
            const deletedMarker = `${String(cartId)}:${cartRevision}:delete:${productId}`;
            const clearedMarker = `${String(cartId)}:${cartRevision}:clear:${index}`;
            if (releasedReservationIds.includes(deletedMarker) || releasedReservationIds.includes(clearedMarker)) {
                const error = new Error("A cart stock reservation has already been released");
                error.status = 409;
                throw error;
            }
        }
        const remainingStock = Number(product.qty);
        if (!Number.isFinite(remainingStock) || remainingStock < 0) {
            const error = new Error("A product has invalid remaining stock");
            error.status = 409;
            throw error;
        }
        const pricePaise = Math.round(Number(product.price) * 100);
        if (!Number.isSafeInteger(pricePaise) || pricePaise < 0) {
            const error = new Error("A product has an invalid price");
            error.status = 409;
            throw error;
        }
        const lineTotalPaise = pricePaise * quantity;
        if (!Number.isSafeInteger(lineTotalPaise) || !Number.isSafeInteger(totalPaise + lineTotalPaise)) {
            const error = new Error("The order total is invalid");
            error.status = 400;
            throw error;
        }
        totalPaise += lineTotalPaise;
        orderItems.push({
            productId: product._id,
            name: product.name || "Product",
            imgurl: product.imgurl || "",
            price: pricePaise / 100,
            quantity,
            total: lineTotalPaise / 100,
            orderItemStatus: 1,
            fulfillmentStatus: "placed",
            sellerId: product.sellerId || product.ownerId || null,
        });
    }

    return { orderItems, totalPaise };
};

module.exports = { checkoutFingerprint, checkoutDetailsFingerprint, buildCODOrderItems };
