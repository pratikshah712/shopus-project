const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");

const GetProductReviews = async (req, res) => {
    try {
        const { productId } = req.params;
        if (!ObjectId.isValid(productId)) {
            return res.status(400).send({ success: false, message: "Valid product ID is required" });
        }
        const db = await ConnectDb();
        const collection = db.collection("ProductReviews");
        const [reviews, summaryRows] = await Promise.all([
            collection
            .find({ productId: new ObjectId(productId), status: "approved" })
            .sort({ createdAt: -1 })
            .limit(100)
            .toArray(),
            collection.aggregate([
                { $match: { productId: new ObjectId(productId), status: "approved" } },
                { $group: { _id: null, count: { $sum: 1 }, average: { $avg: "$rating" } } },
            ]).toArray(),
        ]);
        const summary = summaryRows[0] || { count: 0, average: 0 };
        return res.status(200).send({ success: true, data: reviews, summary: { count: summary.count, average: summary.average } });
    } catch (error) {
        console.error("Failed to fetch product reviews:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch reviews" });
    }
};

const CreateProductReview = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        const { productId } = req.params;
        const rating = Number(req.body.rating);
        const comment = String(req.body.comment || "").trim();
        if (!ObjectId.isValid(productId) || !ObjectId.isValid(String(userId || ""))) {
            return res.status(400).send({ success: false, message: "Valid product is required" });
        }
        if (!Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length < 5 || comment.length > 2000) {
            return res.status(400).send({ success: false, message: "Provide a 1–5 rating and a review of 5–2000 characters" });
        }
        const db = await ConnectDb();
        const userObjectId = new ObjectId(userId.toString());
        const productObjectId = new ObjectId(productId);
        const verifiedOrder = await db.collection("Orders").findOne({
            userId: userObjectId,
            orderStatus: "delivered",
            "items.productId": productObjectId,
        }, { projection: { _id: 1 } });
        if (!verifiedOrder) {
            return res.status(403).send({ success: false, message: "Only customers who received this product can review it" });
        }
        const reviews = db.collection("ProductReviews");
        await reviews.createIndex({ productId: 1, userId: 1 }, { unique: true });
        const review = {
            productId: productObjectId,
            userId: userObjectId,
            username: req.user.username || "Customer",
            orderId: verifiedOrder._id,
            rating,
            comment,
            status: "pending",
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        const result = await reviews.insertOne(review);
        return res.status(201).send({
            success: true,
            message: "Review submitted for moderation",
            data: { ...review, _id: result.insertedId },
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).send({ success: false, message: "You have already reviewed this product" });
        }
        console.error("Failed to create product review:", error.message);
        return res.status(500).send({ success: false, message: "Unable to submit review" });
    }
};

const GetAdminReviews = async (req, res) => {
    try {
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
        const collection = (await ConnectDb()).collection("ProductReviews");
        const [reviews, total] = await Promise.all([
            collection.find({}).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
            collection.countDocuments(),
        ]);
        return res.status(200).send({
            success: true,
            data: reviews,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        });
    } catch (error) {
        console.error("Failed to fetch reviews for moderation:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch reviews" });
    }
};

const ModerateProductReview = async (req, res) => {
    try {
        const { reviewId } = req.params;
        const { status } = req.body;
        if (!ObjectId.isValid(reviewId) || !["approved", "rejected"].includes(status)) {
            return res.status(400).send({ success: false, message: "Valid review ID and moderation status are required" });
        }
        const result = await (await ConnectDb()).collection("ProductReviews").findOneAndUpdate(
            { _id: new ObjectId(reviewId) },
            { $set: { status, updatedAt: new Date(), moderatedBy: req.user._id } },
            { returnDocument: "after" }
        );
        if (!result) return res.status(404).send({ success: false, message: "Review not found" });
        return res.status(200).send({ success: true, data: result });
    } catch (error) {
        console.error("Failed to moderate review:", error.message);
        return res.status(500).send({ success: false, message: "Unable to moderate review" });
    }
};

module.exports = { GetProductReviews, CreateProductReview, GetAdminReviews, ModerateProductReview };
