const previousStatusFor = {
    processing: "placed",
    shipped: "processing",
    delivered: "shipped",
};

const getPreviousFulfillmentStatus = (nextStatus) => previousStatusFor[nextStatus] || null;

const sellerOwnsOrderItem = (item, sellerId, ownedProductIds) => {
    if (!item || !sellerId) return false;
    if (item.sellerId) return String(item.sellerId) === String(sellerId);
    return ownedProductIds.has(String(item.productId));
};

module.exports = { getPreviousFulfillmentStatus, sellerOwnsOrderItem };
