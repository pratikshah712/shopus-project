const RETURN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const getDeliveredAt = (order) => {
    const historyEntry = [...(order.activityHistory || [])]
        .reverse()
        .find((entry) => entry.type === "order.status_changed" && entry.status === "delivered");
    const value = order.deliveredAt || historyEntry?.createdAt;
    const date = value instanceof Date ? value : value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
};

const isWithinReturnWindow = (order, now = new Date()) => {
    const deliveredAt = getDeliveredAt(order);
    if (!deliveredAt || deliveredAt.getTime() > now.getTime()) return false;
    return now.getTime() - deliveredAt.getTime() <= RETURN_WINDOW_MS;
};

const getRemainingQuantity = (item, requests) => {
    const requested = requests
        .filter((request) => !["rejected", "cancelled"].includes(request.status))
        .reduce((total, request) => total + Number(request.quantity || 0), 0);
    return Math.max(0, Number(item.quantity || 0) - requested);
};

const calculateRequestAmount = (item, quantity) => {
    const unitPricePaise = Math.round(Number(item.price) * 100);
    if (!Number.isSafeInteger(unitPricePaise) || unitPricePaise < 0) return null;
    const amountPaise = unitPricePaise * quantity;
    return Number.isSafeInteger(amountPaise) ? amountPaise / 100 : null;
};

const hasRefundCapacity = (orderTotal, priorAmounts, requestedAmount) => {
    const totalPaise = Math.round(Number(orderTotal) * 100);
    const requestPaise = Math.round(Number(requestedAmount) * 100);
    const priorPaise = priorAmounts.reduce((sum, amount) => {
        const value = Number(amount);
        if (!Number.isFinite(value) || value < 0) return Number.NaN;
        return sum + Math.round(value * 100);
    }, 0);
    return Number.isSafeInteger(totalPaise) &&
        totalPaise > 0 &&
        Number.isSafeInteger(requestPaise) &&
        Number.isSafeInteger(priorPaise) &&
        requestPaise > 0 &&
        priorPaise + requestPaise <= totalPaise;
};

module.exports = {
    RETURN_WINDOW_MS,
    getDeliveredAt,
    isWithinReturnWindow,
    getRemainingQuantity,
    calculateRequestAmount,
    hasRefundCapacity,
};
