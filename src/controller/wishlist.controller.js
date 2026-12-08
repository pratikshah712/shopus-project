const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");

let Addwishlist = async (req, res) => {
    try {
        let db = await ConnectDb();
        let wishlistCollection = db.collection("wishlist");
        let productCollection = db.collection("Products");

        let userId = req.user?._id || req.user?.id;
        let { productId } = req.body;

        if (!productId) {
            return res.status(400).send({
                success: false,
                message: "Product ID is required",
            });
        }

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Please login to manage your wishlist",
            });
        }

        if (!ObjectId.isValid(productId.toString())) {
            return res.status(400).send({
                success: false,
                message: "Invalid product ID",
            });
        }

        let product = await productCollection.findOne({
            _id: new ObjectId(productId.toString()),
        });

        if (!product) {
            return res.status(404).send({
                success: false,
                message: "Product not found",
            });
        }

        let wishlist = await wishlistCollection.findOne({
            userId: new ObjectId(userId.toString()),
        });

        if (!wishlist) {
            await wishlistCollection.insertOne({
                userId: new ObjectId(userId.toString()),
                wishlist_items: [
                    {
                        productId: new ObjectId(productId.toString()),
                        addedAt: new Date().toLocaleDateString(),
                    },
                ],
                createdAt: new Date().toLocaleDateString(),
                updatedAt: new Date().toLocaleDateString(),
            });

            return res.status(200).send({
                success: true,
                message: "Product added to wishlist successfully",
            });
        }

        let alreadyExists = wishlist.wishlist_items?.some(
            (item) => item.productId.toString() === productId.toString()
        );

        if (alreadyExists) {
            return res.status(409).send({
                success: false,
                message: "Product already exists in wishlist",
            });
        }

        await wishlistCollection.updateOne(
            { userId: new ObjectId(userId.toString()) },
            {
                $push: {
                    wishlist_items: {
                        productId: new ObjectId(productId.toString()),
                        addedAt: new Date().toLocaleDateString(),
                    },
                },
                $set: {
                    updatedAt: new Date().toLocaleDateString(),
                },
            }
        );

        return res.status(200).send({
            success: true,
            message: "Product added to wishlist successfully",
        });
    } catch (error) {
        console.log("Addwishlist Error:", error);
        return res.status(500).send({
            success: false,
            message: "Internal server error",
        });
    }
};

let Getwishlist = async (req, res) => {
    try {
        let db = await ConnectDb();
        let wishlistCollection = db.collection("wishlist");
        let productCollection = db.collection("Products");

        let userId = req.user?._id || req.user?.id;

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Please login to view your wishlist",
            });
        }

        let wishlist = await wishlistCollection.findOne({
            userId: new ObjectId(userId.toString()),
        });

        if (!wishlist || !wishlist.wishlist_items || wishlist.wishlist_items.length === 0) {
            return res.status(200).send({
                success: true,
                message: "Wishlist is empty",
                data: [],
            });
        }

        let productIds = wishlist.wishlist_items.map((item) => item.productId);

        let products = await productCollection
            .find({
                _id: { $in: productIds },
            })
            .toArray();

        return res.status(200).send({
            success: true,
            message: "Wishlist fetched successfully",
            data: products,
        });
    } catch (error) {
        console.log("Getwishlist Error:", error);
        return res.status(500).send({
            success: false,
            message: "Internal server error",
        });
    }
};

module.exports = { Addwishlist, Getwishlist };