const buildPublicProductFilter = (filter = {}) => ({
    ...filter,
    $or: [
        { moderationStatus: { $exists: false } },
        { moderationStatus: "approved" },
    ],
});

module.exports = { buildPublicProductFilter };
