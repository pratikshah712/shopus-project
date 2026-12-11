const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");
const { publishProductActivity } = require("../services/notificationService");
const { buildPublicProductFilter } = require("../services/productModeration");

const AddProducts = async (req, res) => {
    let db = await ConnectDb()
    let collection = await db.collection("Products")
    let { name,
        category_id,
        brand,
        price,
        qty,
        color,
        size,
        height,
        weight,
        description,
        isAvailable,
        reviews,
        rating,
        imgurl,
    } = req.body;
    if (
        !name ||

        !brand ||
        !price ||

        !description ||

        !rating ||
        !imgurl
    ) {
        return res.status(400).send({
            success: false,
            message: "All fields are required!"
        });
    }

    let normalizedQty = Number(qty);
    if (qty === undefined || qty === null || String(qty).trim() === "" || !Number.isInteger(normalizedQty) || normalizedQty < 0) {
        return res.status(400).send({
            success: false,
            message: "Product quantity must be a non-negative whole number",
        });
    }

    let Product = {
        name,
        category_id,
        brand,
        price,
        qty: normalizedQty,
        color,
        size,
        height,
        weight,
        description,
        isAvailable,
        reviews,
        rating,
        imgurl,
        addedAt: new Date().toLocaleDateString()

    }
    if (String(req.user?.role || "").toLowerCase() === "seller") {
        let sellerId = req.user?._id || req.user?.id;
        if (!sellerId || !ObjectId.isValid(String(sellerId))) {
            return res.status(401).send({ success: false, message: "Please login to add a product" });
        }
        Product.sellerId = new ObjectId(String(sellerId));
        Product.moderationStatus = "pending";
        Product.moderationSubmittedAt = new Date();
    }
    let AddProductsQuery = await collection.insertOne(Product)
    if (AddProductsQuery.acknowledged) {
        const savedProduct = { ...Product, _id: AddProductsQuery.insertedId };
        void publishProductActivity(db, savedProduct, "product.added", { eventKey: "added" });
        if (normalizedQty <= 5) {
            void publishProductActivity(db, savedProduct, "product.low_stock", { eventKey: `low-stock:${Date.now()}` });
        }
        return res.status(200).send({ success: true, message: "Product Added SuccesFully...!" })
    }
}


let FetchProducts = async (req, res) => {
    try {
        let db = await ConnectDb()
        let Products_collection = await db.collection("Products")
        let { keyword = "", brand, category, minPrice, maxPrice, sort = "newest" } = req.query;
        let unsupportedParams = Object.keys(req.query).filter(
            (key) => !["keyword", "brand", "category", "minPrice", "maxPrice", "sort", "page", "limit"].includes(key)
        );
        if (unsupportedParams.length || typeof keyword !== "string" || typeof sort !== "string") {
            return res.status(400).send({ success: false, message: "Invalid search parameters" });
        }
        let hasFilters = Object.keys(req.query).length > 0;
        let filter = {};
        if (keyword.trim()) {
            let escapedKeyword = keyword.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            filter.name = { $regex: escapedKeyword, $options: "i" };
        }
        if (brand) {
            let brands = String(brand).split(",").map((value) => value.trim()).filter(Boolean);
            if (brands.length) filter.brand = brands.length === 1 ? brands[0] : { $in: brands };
        }
        if (category) {
            let categories = String(category).split(",").map((value) => value.trim()).filter(Boolean);
            if (categories.length) filter.category_id = categories.length === 1 ? categories[0] : { $in: categories };
        }
        if (minPrice !== undefined || maxPrice !== undefined) {
            let priceFilter = {};
            if (minPrice !== undefined && (!Number.isFinite(Number(minPrice)) || Number(minPrice) < 0)) {
                return res.status(400).send({ success: false, message: "Minimum price must be a non-negative number" });
            }
            if (maxPrice !== undefined && (!Number.isFinite(Number(maxPrice)) || Number(maxPrice) < 0)) {
                return res.status(400).send({ success: false, message: "Maximum price must be a non-negative number" });
            }
            if (minPrice !== undefined) {
                priceFilter.$gte = Number(minPrice);
            }
            if (maxPrice !== undefined) {
                priceFilter.$lte = Number(maxPrice);
            }
            if (priceFilter.$gte !== undefined && priceFilter.$lte !== undefined && priceFilter.$gte > priceFilter.$lte) {
                return res.status(400).send({ success: false, message: "Valid minimum and maximum prices are required" });
            }
            filter.price = priceFilter;
        }
        let sortOptions = {
            newest: { _id: -1 },
            price_asc: { price: 1, _id: -1 },
            price_desc: { price: -1, _id: -1 },
            name_asc: { name: 1 },
        };
        if (!sortOptions[sort]) {
            return res.status(400).send({ success: false, message: "Unsupported sort option" });
        }
        const catalogFilter = buildPublicProductFilter(filter);
        if (!hasFilters) {
            let Products = await Products_collection.find(catalogFilter, {
                projection: { sellerId: 0, ownerId: 0 },
            }).sort({ _id: -1 }).toArray()
            return res.status(200).send({ success: true, message: "Products found successfully", Products })
        }

        let page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        let limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 24));
        let [Products, total] = await Promise.all([
            Products_collection.find(catalogFilter, {
                projection: { sellerId: 0, ownerId: 0 },
            }).sort(sortOptions[sort]).skip((page - 1) * limit).limit(limit).toArray(),
            Products_collection.countDocuments(catalogFilter),
        ]);
        return res.status(200).send({
            success: true,
            message: "Products found successfully",
            Products,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        })


    } catch (error) {
        console.error("Failed to fetch public products:", error);
        if (error?.message === "MONGODB_URL is not configured") {
            return res.status(503).send({
                success: false,
                message: "Catalog database is not configured",
            });
        }
        return res.status(500).send({
            success: false,
            message: "Unable to fetch products",
        });

    }

}

const GetSellerProducts = async (req, res) => {
    try {
        let sellerId = req.user?._id || req.user?.id;
        if (!sellerId || !ObjectId.isValid(String(sellerId))) {
            return res.status(401).send({ success: false, message: "Please login to view your products" });
        }

        let db = await ConnectDb();
        let Products = await db.collection("Products").find({
            $or: [
                { sellerId: new ObjectId(String(sellerId)) },
                { ownerId: new ObjectId(String(sellerId)) },
            ],
        }).sort({ _id: -1 }).toArray();

        return res.status(200).send({
            success: true,
            message: "Seller products fetched successfully",
            Products,
        });
    } catch (error) {
        console.error("Failed to fetch seller products:", error);
        return res.status(500).send({ success: false, message: "Unable to fetch your products" });
    }
};

let SerchProducts = async (req, res) => {
    try {
        let { keyword } = req.query;
        if (typeof keyword !== "string" || !keyword.trim()) {
            return res.status(400).send({ success: false, message: "search keyword is required" })
        }
        req.query.keyword = keyword.trim();
        return FetchProducts(req, res);
    } catch (error) {
        console.error("Failed to search products:", error.message);
        return res.status(500).send({ success: false, message: "Unable to search products" });
    }
}

const FetchSingleProduct = async (req, res) => {
    try {
        let { _id } = req.params
        let db = await ConnectDb()
        let collection = db.collection("Products")
        if (!ObjectId.isValid(_id)) {
            return res.status(400).send({ success: false, message: "Invalid product ID" });
        }
        let SingleProduct = await collection.findOne(buildPublicProductFilter({ _id: new ObjectId(_id) }))
        if (!SingleProduct) {
            return res.status(404).send({ success: false, message: "Single Product Not Found" })
        }
        return res.status(200).send({ success: true, message: "Single Product Found Succesfull", data: SingleProduct })

    } catch (error) {
        return res.status(500).send({ success: false, message: "Internal server error" })

    }
}


const UpdateProducts = async (req, res) => {

    let { _id } = req.params;
    try {
        if (!ObjectId.isValid(_id)) {
            return res.status(400).send({ success: false, message: "Invalid product ID" });
        }

        let {

            name,
            brand,
            category_id,
            price,
            size,
            description,
            rating,
            imgurl,
            qty
        } = req.body

        if (qty !== undefined) {
            let normalizedQty = Number(qty);
            if (qty === null || String(qty).trim() === "" || !Number.isInteger(normalizedQty) || normalizedQty < 0) {
                return res.status(400).send({
                    success: false,
                    message: "Product quantity must be a non-negative whole number",
                });
            }
            qty = normalizedQty;
        }

        let updateProduct = {
            name,
            brand,
            category_id,
            price,
            size,
            description,
            rating,
            imgurl,
            qty
        }

        let db = await ConnectDb()
        let collection = db.collection("Products")
        let filter = { _id: new ObjectId(_id) };
        if (String(req.user?.role || "").toLowerCase() === "seller") {
            let sellerId = req.user?._id || req.user?.id;
            if (!sellerId || !ObjectId.isValid(String(sellerId))) {
                return res.status(401).send({ success: false, message: "Please login to update a product" });
            }
            filter.$or = [
                { sellerId: new ObjectId(String(sellerId)) },
                { ownerId: new ObjectId(String(sellerId)) },
            ];
        }

        const existingProduct = await collection.findOne(filter);
        if (!existingProduct) {
            return res.status(404).send({ success: false, message: "Product not found" });
        }
        const isSeller = String(req.user?.role || "").toLowerCase() === "seller";
        const setFields = {
            ...updateProduct,
            ...(isSeller ? {
                moderationStatus: "pending",
                moderationSubmittedAt: new Date(),
                moderationRejectionReason: "",
            } : {}),
        };
        let product = await collection.updateOne(
            filter,
            {
                $set: setFields,
                ...(isSeller ? { $push: { moderationHistory: { status: "pending", submittedAt: new Date(), actorId: req.user._id } } } : {}),
            }
        );

        console.log(product);

        if (product.modifiedCount > 0) {
            const savedProduct = { ...existingProduct, ...updateProduct };
            if (qty !== undefined && Number(existingProduct.qty) !== qty) {
                void publishProductActivity(db, savedProduct, "product.stock_updated", {
                    eventKey: `stock:${Date.now()}`,
                });
                if (Number(existingProduct.qty) > 5 && qty <= 5) {
                    void publishProductActivity(db, savedProduct, "product.low_stock", {
                        eventKey: `low-stock:${Date.now()}`,
                    });
                }
            }
            return res.status(200).send({ success: true, message: "Product Update SuccesFul..", product })
        }
        console.log("Params:", req.params);
        console.log("Body:", req.body);


        return res.status(404).send({ success: false, message: "Product Not Found or no changes made" })

    } catch (error) {
        return res.status(500).send({ success: false, message: "Internal Server Error" })
    }
}

let DeleteProducts = async (req, res) => {
    try {
        let { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ success: false, message: "Invalid product ID" });
        }
        let filter = { _id: new ObjectId(id) };
        if (String(req.user?.role || "").toLowerCase() === "seller") {
            let sellerId = req.user?._id || req.user?.id;
            if (!sellerId || !ObjectId.isValid(String(sellerId))) {
                return res.status(401).send({ success: false, message: "Please login to delete a product" });
            }
            filter.$or = [
                { sellerId: new ObjectId(String(sellerId)) },
                { ownerId: new ObjectId(String(sellerId)) },
            ];
        }
        let db = await ConnectDb();
        let collection = db.collection("Products");
        let result = await collection.deleteOne(filter);
        if (result.deletedCount === 1) {
            return res.status(200).send({ success: true, message: "Deleted Succesfull..!" });
        }
        return res.status(404).send({ success: false, message: "Product not found" });
    } catch (error) {
        console.error("Failed to delete product:", error);
        return res.status(500).send({ success: false, message: "Unable to delete product" });
    }
}

let BrandWiseProducts = async (req, res) => {

    try {
        let { id } = req.params

        let db = await ConnectDb()
        let brand_collection = db.collection("Products")
        let BrandWiseProducts = await brand_collection.find(buildPublicProductFilter({ brand: id })).toArray();
        if (BrandWiseProducts) {

            return res.status(200).send({ success: true, message: "BrandWiseProducts Products Found SuccesFully..!", data: BrandWiseProducts })
        }
        console.log(BrandWiseProducts);

    } catch (error) {

        return res.status(500).send({ success: false, message: "Internal Server Error" })
    }


}
let CategoryWiseProducts = async (req, res) => {

    try {
        let { id } = req.params

        let db = await ConnectDb()
        let collection = db.collection("Products")
        let categoryProducts = await collection.find(buildPublicProductFilter({ category_id: id })).toArray();
        if (categoryProducts) {

            return res.status(200).send({ success: true, message: " category wise products are Found  SuccesFully..!", data: categoryProducts })
        }
        console.log(categoryProducts);

    } catch (error) {

        return res.status(500).send({ success: false, message: "Internal Server Error" })
    }


}
const GetPendingProducts = async (req, res) => {
    try {
        const allowed = ["pending", "approved", "rejected"];
        const status = req.query.status || "pending";
        if (!allowed.includes(status)) return res.status(400).send({ success: false, message: "Invalid moderation status" });
        const db = await ConnectDb();
        const products = await db.collection("Products").find(
            { moderationStatus: status },
            { projection: { sellerId: 1, ownerId: 1, name: 1, brand: 1, category_id: 1, price: 1, qty: 1, imgurl: 1, description: 1, moderationStatus: 1, moderationRejectionReason: 1, moderationSubmittedAt: 1, moderationReviewedAt: 1 } },
        ).sort({ moderationSubmittedAt: 1, _id: 1 }).toArray();
        return res.status(200).send({ success: true, data: products });
    } catch (error) {
        console.error("Failed to fetch products for moderation:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch products for moderation" });
    }
};

const UpdateProductModeration = async (req, res) => {
    try {
        const { productId } = req.params;
        const { action, reason } = req.body;
        if (!ObjectId.isValid(productId)) return res.status(400).send({ success: false, message: "Invalid product ID" });
        if (!["approve", "reject"].includes(action)) return res.status(400).send({ success: false, message: "Invalid moderation action" });
        if (action === "reject" && (typeof reason !== "string" || !reason.trim())) {
            return res.status(400).send({ success: false, message: "A rejection reason is required" });
        }
        if (reason !== undefined && (typeof reason !== "string" || reason.length > 500)) {
            return res.status(400).send({ success: false, message: "Reason must be at most 500 characters" });
        }
        const db = await ConnectDb();
        const now = new Date();
        const result = await db.collection("Products").updateOne(
            { _id: new ObjectId(productId), moderationStatus: { $in: ["pending", "approved", "rejected"] } },
            {
                $set: {
                    moderationStatus: action === "approve" ? "approved" : "rejected",
                    moderationRejectionReason: action === "reject" ? String(reason || "").trim() : "",
                    moderationReviewedAt: now,
                    moderationReviewedBy: new ObjectId(String(req.user._id)),
                },
                $push: {
                    moderationHistory: {
                        status: action === "approve" ? "approved" : "rejected",
                        reason: action === "reject" ? String(reason || "").trim() : "",
                        reviewedAt: now,
                        actorId: new ObjectId(String(req.user._id)),
                    },
                },
            },
        );
        if (!result.matchedCount) {
            const exists = await db.collection("Products").findOne({ _id: new ObjectId(productId) }, { projection: { _id: 1 } });
            return exists
                ? res.status(409).send({ success: false, message: "Product moderation status changed; refresh and try again" })
                : res.status(404).send({ success: false, message: "Product not found" });
        }
        return res.status(200).send({ success: true, message: `Product ${action}d` });
    } catch (error) {
        console.error("Failed to update product moderation:", error.message);
        return res.status(500).send({ success: false, message: "Unable to update product moderation" });
    }
};

module.exports = {
    AddProducts,
    FetchProducts,
    GetSellerProducts,
    SerchProducts,
    FetchSingleProduct,
    UpdateProducts,
    DeleteProducts,
    BrandWiseProducts,
    CategoryWiseProducts,
    GetPendingProducts,
    UpdateProductModeration,
};