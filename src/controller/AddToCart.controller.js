const { ObjectId } = require("mongodb");
const { randomUUID } = require("node:crypto");
const { ConnectDb } = require("../config/connectDb");
const { publishProductActivity } = require("../services/notificationService");

const ensureCartRevision = async (carts, cart) => {
    if (Number.isInteger(cart.revision)) return cart;
    await carts.updateOne(
        { _id: cart._id, revision: { $exists: false } },
        { $set: { revision: 0 } },
    );
    return carts.findOne({ _id: cart._id });
};

const releaseCartReservation = async (products, productId, quantity, marker) => {
    const result = await products.updateOne(
        { _id: productId, cartRestorationIds: { $ne: marker } },
        {
            $inc: { qty: quantity },
            $addToSet: { cartRestorationIds: marker },
        },
    );
    if (result.matchedCount) return true;
    const product = await products.findOne(
        { _id: productId },
        { projection: { cartRestorationIds: 1 } },
    );
    if (!product) return false;
    if ((product.cartRestorationIds || []).includes(marker)) return true;
    throw new Error("Cart stock restoration was not applied");
};

const renewCartMutationLock = async (carts, cart, leaseOwner) => {
    const result = await carts.updateOne(
        { _id: cart._id, revision: cart.revision, checkoutLockKey: leaseOwner },
        { $set: { checkoutLockUntil: new Date(Date.now() + 5 * 60 * 1000) } },
    );
    if (!result.matchedCount) {
        throw new Error("Cart stock-restoration lease was lost");
    }
};

const hasReleasedCartReservation = async (products, cart) => {
    for (let index = 0; index < (cart.items || []).length; index += 1) {
        const item = cart.items[index];
        if (!ObjectId.isValid(String(item.productId))) return true;
        const product = await products.findOne(
            { _id: new ObjectId(String(item.productId)) },
            { projection: { cartRestorationIds: 1 } },
        );
        if (!product) return true;
        const marker = `${String(cart._id)}:${cart.revision}:clear:${index}`;
        if ((product.cartRestorationIds || []).includes(marker)) return true;
    }
    return false;
};

const publishLowStockAlert = (db, product, previousQuantity, nextQuantity) => {
    if (previousQuantity > 5 && nextQuantity <= 5) {
        void publishProductActivity(db, product, "product.low_stock", {
            eventKey: `low-stock:${Date.now()}`,
        });
    }
};

let AddToCart = async (req, res) => {
    let reservedProductId = null;
    let reservedQuantity = 0;
    try {
        let db = await ConnectDb();
        let CartCollection = db.collection("Cart");
        let ProductCollection = db.collection("Products");
        let userId = req.user?._id || req.user?.id;
        let { productId, quantity } = req.body;

        if (!userId || !ObjectId.isValid(String(userId))) {
            return res.status(400).send({
                success: false,
                message: "Please login to add products to your cart",
            });
        }
        if (!productId || !ObjectId.isValid(String(productId))) {
            return res.status(400).send({
                success: false,
                message: "Valid product ID is required",
            });
        }

        quantity = Number(quantity);
        if (!Number.isSafeInteger(quantity) || quantity <= 0) {
            return res.status(400).send({
                success: false,
                message: "Quantity must be a positive whole number",
            });
        }

        let userObjectId = new ObjectId(String(userId));
        let productObjectId = new ObjectId(String(productId));
        let product = await ProductCollection.findOne({ _id: productObjectId });
        if (!product) {
            return res.status(404).send({
                success: false,
                message: "Product not found",
            });
        }
        if (product.moderationStatus && product.moderationStatus !== "approved") {
            return res.status(404).send({ success: false, message: "Product not found" });
        }

        let availableQuantity = Number(product.qty);
        if (!Number.isFinite(availableQuantity) || availableQuantity <= 0) {
            return res.status(400).send({
                success: false,
                message: "This product is currently out of stock",
            });
        }
        if (typeof product.qty !== "number") {
            await ProductCollection.updateOne(
                { _id: productObjectId, qty: product.qty },
                { $set: { qty: availableQuantity } }
            );
        }

        let cart = await CartCollection.findOne({ userId: userObjectId });
        if (cart) cart = await ensureCartRevision(CartCollection, cart);
        if (cart?.checkoutLockUntil && cart.checkoutLockUntil > new Date()) {
            return res.status(409).send({
                success: false,
                message: "Checkout is in progress; try changing your cart again shortly",
            });
        }
        if (cart && await hasReleasedCartReservation(ProductCollection, cart)) {
            return res.status(409).send({
                success: false,
                message: "Cart stock recovery is pending; clear the cart before adding items",
            });
        }

        let reservation = await ProductCollection.updateOne(
            { _id: productObjectId, qty: { $gte: quantity } },
            { $inc: { qty: -quantity } }
        );
        if (reservation.modifiedCount !== 1) {
            let latestProduct = await ProductCollection.findOne({ _id: productObjectId }, { projection: { qty: 1 } });
            return res.status(400).send({
                success: false,
                message: `Only ${Number(latestProduct?.qty) || 0} products available`,
            });
        }
        reservedProductId = productObjectId;
        reservedQuantity = quantity;
        let price = Number(product.price);
        if (!cart) {
            let total = price * quantity;
            await CartCollection.insertOne({
                userId: userObjectId,
                items: [
                    {
                        productId: productObjectId,
                        price: price,
                        quantity: quantity,
                        total: total,
                        stockReserved: true,
                        cartStatus: 1,
                        add_At: new Date().toLocaleDateString(),
                    },
                ],


                add_At: new Date().toLocaleDateString(),
                updated_At: new Date().toLocaleDateString(),
                revision: 0,
            });
            reservedQuantity = 0;
            publishLowStockAlert(db, product, availableQuantity, availableQuantity - quantity);
            return res.status(200).send({
                success: true,
                message: "Product added to cart successfully",
            });
        }

        let itemIndex = cart.items.findIndex(
            (item) => String(item.productId) === String(productObjectId)
        );
        if (itemIndex !== -1) {
            let updateResult = await CartCollection.updateOne(
                {
                    _id: cart._id,
                    userId: userObjectId,
                    "items.productId": productObjectId,
                    $or: [
                        { checkoutLockUntil: { $exists: false } },
                        { checkoutLockUntil: { $lte: new Date() } },
                    ],
                },
                {
                    $set: {
                        "items.$.price": price,
                        "items.$.cartStatus": 1,
                        updated_At: new Date().toLocaleDateString(),
                    },
                    $inc: {
                        "items.$.quantity": quantity,
                        "items.$.total": price * quantity,
                        revision: 1,
                    },
                }
            );
            if (updateResult.matchedCount !== 1) {
                throw new Error("Cart item changed while adding product");
            }
            reservedQuantity = 0;
            publishLowStockAlert(db, product, availableQuantity, availableQuantity - quantity);
            return res.status(200).send({
                success: true,
                message: "Cart quantity updated successfully",
            });
        }

        let total = price * quantity;
        let updateResult = await CartCollection.updateOne(
            {
                _id: cart._id,
                userId: userObjectId,
                $or: [
                    { checkoutLockUntil: { $exists: false } },
                    { checkoutLockUntil: { $lte: new Date() } },
                ],
            },
            {
                $push: {
                    items: {
                        productId: productObjectId,
                        price: price,
                        quantity: quantity,
                        total: total,
                        stockReserved: true,
                        cartStatus: 1,
                        add_At: new Date().toLocaleDateString(),
                    },
                },


                $set: {
                    updated_At: new Date().toLocaleDateString(),
                },
                $inc: { revision: 1 },
            }
        );
        if (updateResult.matchedCount !== 1) {
            throw new Error("Cart could not be updated");
        }
        reservedQuantity = 0;
        publishLowStockAlert(db, product, availableQuantity, availableQuantity - quantity);
        return res.status(200).send({
            success: true,
            message: "Product added to cart successfully",
        });
    } catch (error) {
        if (reservedProductId && reservedQuantity > 0) {
            try {
                let db = await ConnectDb();
                await db.collection("Products").updateOne(
                    { _id: reservedProductId },
                    { $inc: { qty: reservedQuantity } }
                );
            } catch (restoreError) {
                console.error("Failed to restore stock after cart failure:", restoreError);
            }
        }
        console.error("Add To Cart Error:", error);
        return res.status(500).send({
            success: false,
            message: "Internal server error",
        });
    }
};



let GetCart = async (req, res) => {
    try {

        let db = await ConnectDb();

        let CartCollection = db.collection("Cart");

        // ==========================================
        // GET USER ID
        // ==========================================

        let user = req.user;
        let userId = user?._id || user?.userId || user?.id || user;

        if (!userId) {
            return res.status(400).send({
                success: false,
                message: "User ID not found"
            });
        }

        // ==========================================
        // CONVERT USER ID TO OBJECT ID
        // ==========================================

        let userObjectId;

        if (userId instanceof ObjectId) {
            userObjectId = userId;
        } else {
            if (!ObjectId.isValid(userId.toString())) {
                return res.status(400).send({
                    success: false,
                    message: "Invalid user ID"
                });
            }

            userObjectId = new ObjectId(userId);
        }

        // ==========================================
        // GET CART
        // ==========================================

        let cartData = await CartCollection.aggregate([
            {
                $match: {
                    userId: userObjectId
                }
            },

            {
                $unwind: "$items"
            },

            {
                $lookup: {
                    from: "Products",
                    localField: "items.productId",
                    foreignField: "_id",
                    as: "productDetails"
                }
            },

            {
                $unwind: "$productDetails"
            },

            {
                $project: {
                    _id: 0,

                    productId: "$items.productId",

                    quantity: "$items.quantity",

                    price: "$items.price",

                    total: "$items.total",

                    cartStatus: "$items.cartStatus",

                    name: "$productDetails.name",

                    imgurl: "$productDetails.imgurl",

                    availableQty: "$productDetails.qty"
                }
            }

        ]).toArray();

        // ==========================================
        // CART EMPTY
        // ==========================================

        if (cartData.length === 0) {
            return res.status(200).send({
                success: true,
                message: "Cart is empty",
                data: []
            });
        }

        // ==========================================
        // SUCCESS
        // ==========================================

        return res.status(200).send({
            success: true,
            message: "Cart fetched successfully",
            data: cartData
        });

    } catch (error) {

        console.log("GetCart Error:", error);

        return res.status(500).send({
            success: false,
            message: "Internal server error"
        });
    }
};

// ==========================================
// DELETE SINGLE CART ITEM
// ==========================================

let DeleteSingleCartItem = async (req, res) => {
    let cartLock = null;
    try {
        let db = await ConnectDb();

        let CartCollection = db.collection("Cart");
        let ProductCollection = db.collection("Products");

        // Get product ID from URL
        let { productId } = req.params;

        if (!productId || !ObjectId.isValid(productId)) {
            return res.status(400).send({
                success: false,
                message: "Valid productId is required"
            });
        }

        // Get logged-in user's ID from authentication middleware
        let user = req.user;
        let userId = user?._id || user?.userId || user?.id || user;

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Valid user ID not found"
            });
        }

        let userObjectId = new ObjectId(userId.toString());
        let productObjectId = new ObjectId(productId);

        // Find user's cart
        let cart = await CartCollection.findOne({
            userId: userObjectId
        });

        if (!cart) {
            return res.status(404).send({
                success: false,
                message: "Cart not found"
            });
        }
        cart = await ensureCartRevision(CartCollection, cart);
        if (await hasReleasedCartReservation(ProductCollection, cart)) {
            return res.status(409).send({
                success: false,
                message: "Cart stock recovery is pending; clear the cart before removing items",
            });
        }

        // Find selected item
        let cartItems = cart.items.filter(
            (item) => String(item.productId) === String(productObjectId)
        );

        if (!cartItems.length) {
            return res.status(404).send({
                success: false,
                message: "Product not found in cart"
            });
        }

        // Save quantity before deleting the item
        let quantityToRestore = cartItems.reduce((total, item) => total + Number(item.quantity), 0);
        if (!Number.isSafeInteger(quantityToRestore) || quantityToRestore < 1) {
            return res.status(409).send({ success: false, message: "Cart quantity is invalid" });
        }
        cartLock = randomUUID();
        const claimed = await CartCollection.updateOne(
            {
                _id: cart._id,
                userId: userObjectId,
                revision: cart.revision,
                items: cart.items,
                $or: [
                    { checkoutLockUntil: { $exists: false } },
                    { checkoutLockUntil: { $lte: new Date() } },
                ],
            },
            {
                $set: {
                    checkoutLockKey: cartLock,
                    checkoutLockUntil: new Date(Date.now() + 5 * 60 * 1000),
                },
            }
        );
        if (!claimed.matchedCount) {
            return res.status(409).send({ success: false, message: "Cart changed or checkout is in progress" });
        }

        for (let index = 0; index < cart.items.length; index += 1) {
            const item = cart.items[index];
            if (String(item.productId) !== String(productObjectId)) continue;
            const releaseQuantity = Number(item.quantity);
            if (!Number.isSafeInteger(releaseQuantity) || releaseQuantity < 1) {
                throw new Error("Cart contains an invalid stock reservation");
            }
            const restored = await releaseCartReservation(
                ProductCollection,
                productObjectId,
                releaseQuantity,
                `${String(cart._id)}:${cart.revision}:clear:${index}`,
            );
            if (!restored) console.error("Deleted product had a cart stock reservation that could not be restored");
        }

        const result = await CartCollection.updateOne(
            { _id: cart._id, revision: cart.revision, checkoutLockKey: cartLock },
            {
                $pull: { items: { productId: productObjectId } },
                $set: { updated_At: new Date().toLocaleDateString() },
                $inc: { revision: 1 },
                $unset: { checkoutLockKey: "", checkoutLockUntil: "" },
            },
        );
        if (!result.modifiedCount) {
            return res.status(409).send({ success: false, message: "Cart changed; retry the removal" });
        }

        return res.status(200).send({
            success: true,
            message: "Cart item deleted successfully"
        });

    } catch (error) {
        if (cartLock) {
            try {
                let db = await ConnectDb();
                await db.collection("Cart").updateOne(
                    { checkoutLockKey: cartLock },
                    { $unset: { checkoutLockKey: "", checkoutLockUntil: "" } },
                );
            } catch (releaseError) {
                console.error("Failed to release cart removal lock:", releaseError.message);
            }
        }
        console.log("Delete Single Cart Item Error:", error);

        return res.status(500).send({
            success: false,
            message: "Internal server error"
        });
    }
};
// ==========================================
// CLEAR COMPLETE CART
// ==========================================

let ClearCart = async (req, res) => {
    let cartLock = null;
    try {

        let db = await ConnectDb();

        let CartCollection = db.collection("Cart");
        let ProductCollection = db.collection("Products");

        // ==========================================
        // GET LOGGED-IN USER
        // ==========================================

        let user = req.user;

        let userId = user?._id || user?.userId || user?.id || user;

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Valid user ID not found"
            });
        }

        let userObjectId = new ObjectId(userId.toString());

        // ==========================================
        // FIND USER CART
        // ==========================================

        let cart = await CartCollection.findOne({
            userId: userObjectId
        });

        if (!cart) {
            return res.status(404).send({
                success: false,
                message: "Cart not found"
            });
        }
        cart = await ensureCartRevision(CartCollection, cart);

        // ==========================================
        // CHECK CART EMPTY
        // ==========================================

        if (!cart.items || cart.items.length === 0) {
            return res.status(200).send({
                success: true,
                message: "Cart is already empty"
            });
        }

        cartLock = randomUUID();
        const claimed = await CartCollection.updateOne(
            {
                _id: cart._id,
                userId: userObjectId,
                revision: cart.revision,
                items: cart.items,
                $or: [
                    { checkoutLockUntil: { $exists: false } },
                    { checkoutLockUntil: { $lte: new Date() } },
                ],
            },
            {
                $set: {
                    checkoutLockKey: cartLock,
                    checkoutLockUntil: new Date(Date.now() + 5 * 60 * 1000),
                },
            }
        );
        if (!claimed.matchedCount) {
            return res.status(409).send({ success: false, message: "Cart changed; refresh and try again" });
        }

        for (let index = 0; index < cart.items.length; index += 1) {
            const item = cart.items[index];
            const quantity = Number(item.quantity);
            if (!ObjectId.isValid(String(item.productId)) || !Number.isSafeInteger(quantity) || quantity < 1) {
                throw new Error("Cart contains an invalid stock reservation");
            }
            await renewCartMutationLock(CartCollection, cart, cartLock);
            const restored = await releaseCartReservation(
                ProductCollection,
                new ObjectId(String(item.productId)),
                quantity,
                `${String(cart._id)}:${cart.revision}:clear:${index}`,
            );
            if (!restored) {
                console.error("Cart clear left reserved stock unrecovered for a deleted product");
            }
        }

        const cleared = await CartCollection.updateOne(
            { _id: cart._id, revision: cart.revision, checkoutLockKey: cartLock },
            {
                $set: { items: [], updated_At: new Date().toLocaleDateString() },
                $inc: { revision: 1 },
                $unset: { checkoutLockKey: "", checkoutLockUntil: "" },
            },
        );
        if (!cleared.modifiedCount) {
            return res.status(409).send({ success: false, message: "Cart changed; retry clearing it" });
        }

        // ==========================================
        // SUCCESS
        // ==========================================

        return res.status(200).send({
            success: true,
            message: "Cart cleared successfully"
        });

    } catch (error) {
        if (cartLock) {
            try {
                let db = await ConnectDb();
                await db.collection("Cart").updateOne(
                    { checkoutLockKey: cartLock },
                    { $unset: { checkoutLockKey: "", checkoutLockUntil: "" } },
                );
            } catch (releaseError) {
                console.error("Failed to release cart clear lock:", releaseError.message);
            }
        }

        console.log("Clear Cart Error:", error);

        return res.status(500).send({
            success: false,
            message: "Internal server error"
        });

    }
};



module.exports = { AddToCart, GetCart,DeleteSingleCartItem ,ClearCart};
