const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");
const { AddToCart } = require("../controller/AddToCart.controller");
const { sanitizeText } = require("./chatSanitizer");
const { getWebsiteGuide } = require("./chatKnowledge");
const { buildPublicProductFilter } = require("./productModeration");
const { getAccountAccessError, hasSellerAccess, normalizeRole } = require("../middleware/accountAccess");

const USER_ROLES = ["user", "seller", "admin"];
const MAX_RESULTS = 10;
const MAX_CATALOG_RESULTS = 50;
const MAX_CATALOG_PAGE = 1_000;
const MAX_TICKET_RESULTS = 50;
const MAX_CHAT_CART_QUANTITY = 99;
const CHAT_TICKET_STATUSES = ["open", "in_progress", "resolved", "closed", "pending"];

const safeText = sanitizeText;

const isProductAvailable = (product) => {
    const availability = typeof product.isAvailable === "string"
        ? product.isAvailable.toLowerCase()
        : product.isAvailable;
    const explicitlyUnavailable = availability === false || availability === 0 || availability === "false" || availability === "0";
    return !explicitlyUnavailable && Number.isFinite(Number(product.qty)) && Number(product.qty) > 0;
};

const toIsoDate = (value) => {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const requireRole = (role, allowedRoles) => {
    if (!USER_ROLES.includes(role) || !allowedRoles.includes(role)) {
        throw new Error("This information is not available for your account.");
    }
};

const validateArguments = (args, allowedKeys, requiredKeys = []) => {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new Error("Tool arguments must be an object.");
    }
    if (Object.keys(args).some((key) => !allowedKeys.includes(key))) {
        throw new Error("Tool arguments contain unsupported fields.");
    }
    if (requiredKeys.some((key) => args[key] === undefined)) {
        throw new Error("Required tool arguments are missing.");
    }
};

const validateLimit = (value, maximum = MAX_RESULTS) => {
    if (value === undefined) return maximum;
    if (!Number.isInteger(value) || value < 1 || value > maximum) {
        throw new Error(`The result limit must be between 1 and ${maximum}.`);
    }
    return value;
};

const getTicketStatusFilter = (status) => (
    status === "pending" ? { $in: ["open", "in_progress"] } : status
);

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const mapProduct = (product) => ({
    productId: String(product._id),
    name: safeText(product.name, 120),
    description: safeText(product.description, 160),
    brand: safeText(product.brand, 80),
    category: safeText(product.category_id, 80),
    price: Number.isFinite(Number(product.price)) ? Number(product.price) : null,
    availableUnits: Number.isFinite(Number(product.qty)) ? Number(product.qty) : null,
    isAvailable: isProductAvailable(product),
    color: safeText(product.color, 50),
    size: safeText(product.size, 50),
    height: safeText(product.height, 40),
    weight: safeText(product.weight, 40),
    rating: Number.isFinite(Number(product.rating)) ? Number(product.rating) : null,
});

const getCatalogReferenceValues = async (db, collectionName, nameField, value) => {
    const normalizedValue = value.trim();
    const values = [normalizedValue];
    if (ObjectId.isValid(normalizedValue)) {
        values.push(new ObjectId(normalizedValue));
    } else {
        const references = await db.collection(collectionName)
            .find(
                { [nameField]: { $regex: escapeRegex(normalizedValue), $options: "i" } },
                { projection: { _id: 1 } },
            )
            .limit(MAX_RESULTS)
            .toArray();
        for (const reference of references) {
            values.push(String(reference._id), reference._id);
        }
    }

    const uniqueValues = new Map();
    for (const item of values) {
        uniqueValues.set(`${typeof item}:${String(item)}`, item);
    }
    return [...uniqueValues.values()];
};

const toolDefinitions = [
    {
        name: "getWebsiteGuide",
        description: "Search the verified Shopus site guide for features, navigation, customer flows, seller tools, admin pages, support, or policy guidance. Pass the user's topic when known.",
        roles: USER_ROLES,
        parameters: {
            type: "object",
            properties: { topic: { type: "string", maxLength: 80, description: "A short topic or user question to find relevant site guidance." } },
            additionalProperties: false,
        },
    },
    {
        name: "getPaymentMethods",
        description: "Check which checkout payment options are enabled by the Shopus backend.",
        roles: USER_ROLES,
        parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "getPublicProducts",
        description: "Search public products across catalog fields and return one page of up to 50 matching products, including total matching count and whether more pages exist. Supports page, keyword, brand/category names or IDs, color, size, inclusive price/rating/review-count/stock/height/weight ranges, availability, and strict priceAbove. Use the matching fields for any filters the user requests.",
        roles: USER_ROLES,
        parameters: {
            type: "object",
            properties: {
                keyword: { type: "string", maxLength: 80 },
                brand: { type: "string", maxLength: 100 },
                category: { type: "string", maxLength: 100 },
                color: { type: "string", maxLength: 80 },
                size: { type: "string", maxLength: 80 },
                priceAbove: { type: "number", minimum: 0, description: "Include only products priced strictly above this amount in INR." },
                minPrice: { type: "number", minimum: 0, description: "Inclusive minimum product price in INR." },
                maxPrice: { type: "number", minimum: 0, description: "Inclusive maximum product price in INR." },
                minRating: { type: "number", minimum: 0, description: "Inclusive minimum product rating." },
                maxRating: { type: "number", minimum: 0, description: "Inclusive maximum product rating." },
                minReviews: { type: "number", minimum: 0, description: "Inclusive minimum review count." },
                maxReviews: { type: "number", minimum: 0, description: "Inclusive maximum review count." },
                minStock: { type: "number", minimum: 0, description: "Inclusive minimum inventory quantity." },
                maxStock: { type: "number", minimum: 0, description: "Inclusive maximum inventory quantity." },
                minHeight: { type: "number", minimum: 0, description: "Inclusive minimum product height." },
                maxHeight: { type: "number", minimum: 0, description: "Inclusive maximum product height." },
                minWeight: { type: "number", minimum: 0, description: "Inclusive minimum product weight." },
                maxWeight: { type: "number", minimum: 0, description: "Inclusive maximum product weight." },
                availability: { type: "string", enum: ["available", "unavailable", "all"], description: "Filter to in-stock products, out-of-stock products, or all products." },
                onlyAvailable: { type: "boolean", description: "Include only products with positive inventory and not explicitly marked unavailable." },
                limit: { type: "integer", minimum: 1, maximum: MAX_CATALOG_RESULTS, description: "Maximum number of matching products to return; defaults to 50." },
                page: { type: "integer", minimum: 1, maximum: MAX_CATALOG_PAGE, description: "1-based result page; defaults to 1." },
            },
            additionalProperties: false,
        },
    },
    {
        name: "getProductDetails",
        description: "Get public details for one catalog product by its product ID.",
        roles: USER_ROLES,
        parameters: {
            type: "object",
            properties: { productId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } },
            required: ["productId"],
            additionalProperties: false,
        },
    },
    {
        name: "getCategories",
        description: "List available product categories.",
        roles: USER_ROLES,
        parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "getBrands",
        description: "List available product brands.",
        roles: USER_ROLES,
        parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "getMyProfile",
        description: "Check the signed-in user's basic profile status; never return contact details.",
        roles: ["user"],
        parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "getMyCart",
        description: "Read the signed-in user's own cart and item totals.",
        roles: ["user"],
        parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "addProductToCart",
        description: "Add a specific in-stock product to the authenticated user's own cart only when they explicitly ask to add it. Use a productId returned by getPublicProducts or getProductDetails. This does not place an order or start checkout.",
        roles: ["user"],
        parameters: {
            type: "object",
            properties: {
                productId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" },
                quantity: { type: "integer", minimum: 1, maximum: MAX_CHAT_CART_QUANTITY },
            },
            required: ["productId"],
            additionalProperties: false,
        },
    },
    {
        name: "getMyWishlist",
        description: "Read the signed-in user's own wishlist.",
        roles: ["user"],
        parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "getMyOrders",
        description: "Read a limited summary of the signed-in user's own orders.",
        roles: ["user"],
        parameters: {
            type: "object",
            properties: { limit: { type: "integer", minimum: 1, maximum: MAX_RESULTS } },
            additionalProperties: false,
        },
    },
    {
        name: "getMyOrderDetails",
        description: "Read one of the signed-in user's own orders by order ID.",
        roles: ["user"],
        parameters: {
            type: "object",
            properties: { orderId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } },
            required: ["orderId"],
            additionalProperties: false,
        },
    },
    {
        name: "getMySupportTickets",
        description: "Read status summaries of the signed-in user's own support tickets.",
        roles: ["user"],
        parameters: {
            type: "object",
            properties: {
                limit: { type: "integer", minimum: 1, maximum: MAX_TICKET_RESULTS },
                status: { type: "string", enum: CHAT_TICKET_STATUSES },
            },
            additionalProperties: false,
        },
    },
    {
        name: "getMySellerProducts",
        description: "Read up to 50 products and inventory records owned by the signed-in seller.",
        roles: ["seller"],
        parameters: {
            type: "object",
            properties: { limit: { type: "integer", minimum: 1, maximum: MAX_CATALOG_RESULTS } },
            additionalProperties: false,
        },
    },
    {
        name: "getMySellerTickets",
        description: "Read support ticket summaries only for products owned by the signed-in seller.",
        roles: ["seller"],
        parameters: {
            type: "object",
            properties: {
                limit: { type: "integer", minimum: 1, maximum: MAX_TICKET_RESULTS },
                status: { type: "string", enum: CHAT_TICKET_STATUSES },
            },
            additionalProperties: false,
        },
    },
    {
        name: "getAdminSupportTickets",
        description: "Read support ticket status summaries for an administrator, optionally filtered by status.",
        roles: ["admin"],
        parameters: {
            type: "object",
            properties: {
                limit: { type: "integer", minimum: 1, maximum: MAX_TICKET_RESULTS },
                status: { type: "string", enum: CHAT_TICKET_STATUSES },
            },
            additionalProperties: false,
        },
    },
    {
        name: "getAdminOverview",
        description: "Read aggregate Shopus counts and status totals for an authorized admin.",
        roles: ["admin"],
        parameters: { type: "object", properties: {}, additionalProperties: false },
    },
];

const toGeminiSchema = (schema) => {
    const compatible = {};
    for (const key of ["type", "description", "required", "enum"]) {
        if (schema[key] !== undefined) compatible[key] = schema[key];
    }
    if (schema.properties && Object.keys(schema.properties).length > 0) {
        compatible.properties = Object.fromEntries(
            Object.entries(schema.properties).map(([name, property]) => [name, toGeminiSchema(property)]),
        );
    }
    if (schema.items) compatible.items = toGeminiSchema(schema.items);
    return compatible;
};

const getAvailableTools = (role, provider, allowedNames) => toolDefinitions
    .filter((tool) => tool.roles.includes(role) && (!allowedNames || allowedNames.includes(tool.name)))
    .map(({ name, description, parameters }) => ({
        type: "function",
        function: {
            name,
            description,
            parameters: provider === "gemini" ? toGeminiSchema(parameters) : parameters,
        },
    }));

const executeChatTool = async ({ name, args, account }) => {
    const definition = toolDefinitions.find((tool) => tool.name === name);
    if (!definition) {
        throw new Error("This assistant tool is not available.");
    }
    if (!account?.id || !ObjectId.isValid(String(account.id))) {
        throw new Error("This information is not available for your account.");
    }

    const db = await ConnectDb();
    const currentAccount = await db.collection("users").findOne(
        { _id: new ObjectId(String(account.id)) },
        { projection: { role: 1, sellerApplication: 1, deletedAt: 1, deleted: 1, active: 1, suspended: 1 } },
    );
    const accountAccessError = getAccountAccessError(currentAccount);
    if (accountAccessError) throw new Error("This information is not available for your account.");
    const currentRole = normalizeRole(currentAccount.role);
    requireRole(currentRole, definition.roles);
    if (currentRole === "seller" && !hasSellerAccess(currentAccount)) {
        throw new Error("Seller access is not approved.");
    }
    switch (name) {
        case "getWebsiteGuide":
            validateArguments(args, ["topic"]);
            if (args.topic !== undefined && (typeof args.topic !== "string" || args.topic.length > 80)) {
                throw new Error("The website guide topic must be 80 characters or fewer.");
            }
            return getWebsiteGuide(currentRole, args.topic?.trim());
        case "getPaymentMethods":
            validateArguments(args, []);
            return {
                cashOnDelivery: true,
                razorpay: Boolean(process.env.RAZORPAY_KEY_ID?.trim() && process.env.RAZORPAY_KEY_SECRET?.trim()),
                details: "No payment credentials are returned. Online payment availability is based only on whether the server is configured.",
            };
        case "getPublicProducts": {
            const allowedArguments = [
                "keyword", "brand", "category", "color", "size", "priceAbove",
                "minPrice", "maxPrice", "minRating", "maxRating", "minReviews",
                "maxReviews", "minStock", "maxStock", "minHeight", "maxHeight",
                "minWeight", "maxWeight", "availability", "onlyAvailable",
                "limit", "page",
            ];
            validateArguments(args, allowedArguments);
            if (args.keyword !== undefined && (typeof args.keyword !== "string" || args.keyword.length > 80)) {
                throw new Error("The product keyword must be 80 characters or fewer.");
            }
            if (args.brand !== undefined && (typeof args.brand !== "string" || args.brand.length > 100)) {
                throw new Error("The brand filter must be 100 characters or fewer.");
            }
            if (args.category !== undefined && (typeof args.category !== "string" || args.category.length > 100)) {
                throw new Error("The category filter must be 100 characters or fewer.");
            }
            if (args.color !== undefined && (typeof args.color !== "string" || args.color.length > 80)) {
                throw new Error("The color filter must be 80 characters or fewer.");
            }
            if (args.size !== undefined && (typeof args.size !== "string" || args.size.length > 80)) {
                throw new Error("The size filter must be 80 characters or fewer.");
            }
            if (args.priceAbove !== undefined && (!Number.isFinite(args.priceAbove) || args.priceAbove < 0)) {
                throw new Error("The price threshold must be a non-negative number.");
            }
            const ranges = [
                ["minPrice", "maxPrice", "price", "price"],
                ["minRating", "maxRating", "rating", "rating"],
                ["minReviews", "maxReviews", "review count", "reviews"],
                ["minStock", "maxStock", "stock", "qty"],
                ["minHeight", "maxHeight", "height", "height"],
                ["minWeight", "maxWeight", "weight", "weight"],
            ];
            for (const [minimumKey, maximumKey, label] of ranges) {
                for (const key of [minimumKey, maximumKey]) {
                    if (args[key] !== undefined && (!Number.isFinite(args[key]) || args[key] < 0)) {
                        throw new Error(`The ${label} ${key === minimumKey ? "minimum" : "maximum"} must be a non-negative number.`);
                    }
                }
                if (args[minimumKey] !== undefined && args[maximumKey] !== undefined && args[minimumKey] > args[maximumKey]) {
                    throw new Error(`The ${label} minimum cannot exceed the maximum.`);
                }
            }
            if (args.availability !== undefined && !["available", "unavailable", "all"].includes(args.availability)) {
                throw new Error("Availability must be available, unavailable, or all.");
            }
            if (args.onlyAvailable !== undefined && typeof args.onlyAvailable !== "boolean") {
                throw new Error("The availability filter must be true or false.");
            }
            if (args.availability !== undefined && args.onlyAvailable !== undefined) {
                throw new Error("Use either availability or onlyAvailable, not both.");
            }
            if (args.page !== undefined && (!Number.isInteger(args.page) || args.page < 1 || args.page > MAX_CATALOG_PAGE)) {
                throw new Error(`The product page must be between 1 and ${MAX_CATALOG_PAGE}.`);
            }
            const filter = {};
            if (args.keyword?.trim()) {
                const terms = args.keyword.trim().split(/\s+/);
                const searchableFields = ["name", "description", "color", "size"];
                filter.$and = terms.map((term) => ({
                    $or: searchableFields.map((field) => ({
                        [field]: { $regex: escapeRegex(term), $options: "i" },
                    })),
                }));
            }
            if (args.brand?.trim()) {
                filter.brand = {
                    $in: await getCatalogReferenceValues(db, "Brand", "BrandName", args.brand),
                };
            }
            if (args.category?.trim()) {
                filter.category_id = {
                    $in: await getCatalogReferenceValues(db, "Cateogry", "CateogryName", args.category),
                };
            }
            if (args.color?.trim()) {
                filter.color = { $regex: escapeRegex(args.color.trim()), $options: "i" };
            }
            if (args.size?.trim()) {
                const sizePattern = `(^|[,\\s/|])${escapeRegex(args.size.trim())}($|[,\\s/|])`;
                filter.size = { $regex: sizePattern, $options: "i" };
            }
            const numericConditions = [];
            const convertNumericField = (field) => ({
                $convert: { input: `$${field}`, to: "double", onError: null, onNull: null },
            });
            for (const [minimumKey, maximumKey, , field] of ranges) {
                if (args[minimumKey] !== undefined) {
                    numericConditions.push({ $gte: [convertNumericField(field), args[minimumKey]] });
                }
                if (args[maximumKey] !== undefined) {
                    numericConditions.push({ $lte: [convertNumericField(field), args[maximumKey]] });
                }
            }
            if (args.priceAbove !== undefined) {
                numericConditions.push({ $gt: [convertNumericField("price"), args.priceAbove] });
            }
            const availabilityValue = {
                $toLower: {
                    $convert: { input: "$isAvailable", to: "string", onError: "", onNull: "" },
                },
            };
            const explicitlyUnavailable = { $in: [availabilityValue, ["false", "0"]] };
            const stockValue = { $ifNull: [convertNumericField("qty"), 0] };
            if (args.onlyAvailable || args.availability === "available") {
                numericConditions.push(
                    { $gt: [stockValue, 0] },
                    { $not: [explicitlyUnavailable] },
                );
            }
            if (args.availability === "unavailable") {
                numericConditions.push({
                    $or: [
                        { $lte: [stockValue, 0] },
                        explicitlyUnavailable,
                    ],
                });
            }
            if (numericConditions.length === 1) filter.$expr = numericConditions[0];
            else if (numericConditions.length > 1) filter.$expr = { $and: numericConditions };
            const limit = validateLimit(args.limit, MAX_CATALOG_RESULTS);
            const page = args.page === undefined ? 1 : args.page;
            const [totalProducts, products] = await Promise.all([
                db.collection("Products").countDocuments(buildPublicProductFilter(filter)),
                db.collection("Products")
                    .find(buildPublicProductFilter(filter), {
                        projection: {
                            name: 1, description: 1, brand: 1, category_id: 1, price: 1,
                            qty: 1, isAvailable: 1, color: 1, size: 1, height: 1,
                            weight: 1, rating: 1,
                        },
                    })
                    .sort({ _id: -1 })
                    .skip((page - 1) * limit)
                    .limit(limit)
                    .toArray(),
            ]);
            return {
                totalProducts,
                page,
                pageSize: limit,
                hasMore: page * limit < totalProducts,
                products: products.map(mapProduct),
            };
        }
        case "getProductDetails": {
            validateArguments(args, ["productId"], ["productId"]);
            if (typeof args.productId !== "string" || !ObjectId.isValid(args.productId)) {
                throw new Error("A valid product ID is required.");
            }
            const product = await db.collection("Products").findOne(
                buildPublicProductFilter({ _id: new ObjectId(args.productId) }),
                {
                    projection: {
                        name: 1, description: 1, brand: 1, category_id: 1, price: 1,
                        qty: 1, isAvailable: 1, color: 1, size: 1, height: 1,
                        weight: 1, rating: 1,
                    },
                },
            );
            return product ? mapProduct(product) : { found: false };
        }
        case "addProductToCart": {
            validateArguments(args, ["productId", "quantity"], ["productId"]);
            if (typeof args.productId !== "string" || !ObjectId.isValid(args.productId)) {
                throw new Error("A valid product ID is required.");
            }
            const quantity = args.quantity === undefined ? 1 : args.quantity;
            if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CHAT_CART_QUANTITY) {
                throw new Error(`Quantity must be a whole number between 1 and ${MAX_CHAT_CART_QUANTITY}.`);
            }
            const productId = new ObjectId(args.productId);
            const product = await db.collection("Products").findOne(
                buildPublicProductFilter({ _id: productId }),
                { projection: { name: 1, price: 1, qty: 1, isAvailable: 1 } },
            );
            if (!product) return { added: false, message: "That product could not be found in the catalog." };
            if (!isProductAvailable(product)) {
                return { added: false, product: safeText(product.name, 160), message: "That product is currently unavailable." };
            }

            const cartResponse = {
                statusCode: 200,
                body: null,
                status(code) {
                    this.statusCode = code;
                    return this;
                },
                send(body) {
                    this.body = body;
                    return this;
                },
            };
            await AddToCart({
                user: { _id: account.id },
                body: { productId: String(productId), quantity },
            }, cartResponse);
            if (cartResponse.statusCode < 200 || cartResponse.statusCode >= 300 || !cartResponse.body?.success) {
                return {
                    added: false,
                    product: safeText(product.name, 160),
                    message: safeText(cartResponse.body?.message || "The product could not be added to your cart.", 200),
                };
            }
            return {
                added: true,
                product: safeText(product.name, 160),
                quantity,
                unitPrice: Number.isFinite(Number(product.price)) ? Number(product.price) : null,
                message: "Product added to your cart. The cart is not an order; checkout is still required.",
            };
        }
        case "getCategories": {
            validateArguments(args, []);
            const categories = await db.collection("Cateogry")
                .find({}, { projection: { CateogryName: 1 } })
                .limit(50)
                .toArray();
            return categories.map((item) => safeText(item.CateogryName, 100));
        }
        case "getBrands": {
            validateArguments(args, []);
            const brands = await db.collection("Brand")
                .find({}, { projection: { BrandName: 1, Descriptin: 1 } })
                .limit(50)
                .toArray();
            return brands.map((item) => ({
                name: safeText(item.BrandName, 100),
                description: safeText(item.Descriptin, 300),
            }));
        }
        case "getMyProfile":
            requireRole(account.role, USER_ROLES);
            validateArguments(args, []);
            return { available: true, role: currentRole, editProfilePath: "/userProfile" };
        case "getMyCart": {
            requireRole(account.role, ["user"]);
            validateArguments(args, []);
            const cart = await db.collection("Cart").findOne(
                { userId: account.id },
                { projection: { items: 1 } },
            );
            const items = (cart?.items || []).slice(0, 20);
            const productIds = items
                .map((item) => item.productId)
                .filter((id) => id && ObjectId.isValid(String(id)))
                .map((id) => new ObjectId(String(id)));
            const products = await db.collection("Products")
                .find({ _id: { $in: productIds } }, { projection: { name: 1 } })
                .toArray();
            const productNames = new Map(products.map((product) => [String(product._id), safeText(product.name, 160)]));
            return items.map((item) => ({
                product: productNames.get(String(item.productId)) || "Unavailable product",
                quantity: Number(item.quantity) || 0,
                unitPrice: Number(item.price) || 0,
                total: Number(item.total) || 0,
            }));
        }
        case "getMyWishlist": {
            requireRole(account.role, ["user"]);
            validateArguments(args, []);
            const wishlist = await db.collection("wishlist").findOne(
                { userId: account.id },
                { projection: { wishlist_items: 1 } },
            );
            const productIds = (wishlist?.wishlist_items || [])
                .slice(0, 20)
                .map((item) => item.productId)
                .filter((id) => id && ObjectId.isValid(String(id)))
                .map((id) => new ObjectId(String(id)));
            const products = await db.collection("Products")
                .find(
                    buildPublicProductFilter({ _id: { $in: productIds } }),
                    { projection: { name: 1, brand: 1, price: 1, qty: 1, isAvailable: 1 } },
                )
                .toArray();
            return products.map((product) => ({
                name: safeText(product.name, 160),
                brand: safeText(product.brand, 100),
                price: Number(product.price) || 0,
                isAvailable: isProductAvailable(product),
            }));
        }
        case "getMyOrders": {
            requireRole(account.role, ["user"]);
            validateArguments(args, ["limit"]);
            const limit = validateLimit(args.limit);
            const orders = await db.collection("Orders")
                .find(
                    { userId: account.id },
                    { projection: { items: 1, total: 1, paymentMethod: 1, paymentStatus: 1, orderStatus: 1, tracking: 1, createdAt: 1, add_At: 1 } },
                )
                .sort({ _id: -1 })
                .limit(limit)
                .toArray();
            return orders.map((order) => ({
                orderId: String(order._id),
                status: safeText(order.orderStatus, 40),
                paymentStatus: safeText(order.paymentStatus, 40),
                paymentMethod: safeText(order.paymentMethod, 40),
                total: Number(order.total) || 0,
                createdAt: toIsoDate(order.createdAt || order.add_At),
                tracking: order.tracking ? {
                    carrier: safeText(order.tracking.carrier, 100),
                    trackingNumber: safeText(order.tracking.trackingNumber, 100),
                    shippedAt: toIsoDate(order.tracking.shippedAt),
                } : null,
                items: (order.items || []).slice(0, 10).map((item) => ({
                    name: safeText(item.name, 160),
                    quantity: Number(item.quantity) || 0,
                    price: Number(item.price) || 0,
                })),
            }));
        }
        case "getMyOrderDetails": {
            requireRole(account.role, ["user"]);
            validateArguments(args, ["orderId"], ["orderId"]);
            if (typeof args.orderId !== "string" || !ObjectId.isValid(args.orderId)) {
                throw new Error("A valid order ID is required.");
            }
            const order = await db.collection("Orders").findOne(
                { _id: new ObjectId(args.orderId), userId: account.id },
                { projection: { items: 1, total: 1, paymentMethod: 1, paymentStatus: 1, orderStatus: 1, tracking: 1, createdAt: 1, add_At: 1 } },
            );
            if (!order) return { found: false };
            return {
                orderId: String(order._id),
                status: safeText(order.orderStatus, 40),
                paymentStatus: safeText(order.paymentStatus, 40),
                paymentMethod: safeText(order.paymentMethod, 40),
                total: Number(order.total) || 0,
                createdAt: toIsoDate(order.createdAt || order.add_At),
                tracking: order.tracking ? {
                    carrier: safeText(order.tracking.carrier, 100),
                    trackingNumber: safeText(order.tracking.trackingNumber, 100),
                    shippedAt: toIsoDate(order.tracking.shippedAt),
                } : null,
                items: (order.items || []).slice(0, 10).map((item) => ({
                    name: safeText(item.name, 160),
                    quantity: Number(item.quantity) || 0,
                    price: Number(item.price) || 0,
                    status: safeText(item.orderItemStatus, 40),
                })),
            };
        }
        case "getMySupportTickets": {
            requireRole(account.role, ["user"]);
            validateArguments(args, ["limit", "status"]);
            if (args.status !== undefined && !CHAT_TICKET_STATUSES.includes(args.status)) {
                throw new Error("The support ticket status filter is invalid.");
            }
            const limit = validateLimit(args.limit, MAX_TICKET_RESULTS);
            const tickets = await db.collection("SupportTickets")
                .find(
                    { userId: account.id, ...(args.status ? { status: getTicketStatusFilter(args.status) } : {}) },
                    { projection: { subject: 1, category: 1, productName: 1, status: 1, priority: 1, createdAt: 1, updatedAt: 1 } },
                )
                .sort({ updatedAt: -1, _id: -1 })
                .limit(limit)
                .toArray();
            return tickets.map((ticket) => ({
                subject: safeText(ticket.subject, 160),
                category: safeText(ticket.category, 60),
                product: safeText(ticket.productName, 160),
                status: safeText(ticket.status, 40),
                priority: safeText(ticket.priority, 40),
                updatedAt: toIsoDate(ticket.updatedAt || ticket.createdAt),
            }));
        }
        case "getMySellerProducts": {
            requireRole(account.role, ["seller"]);
            validateArguments(args, ["limit"]);
            const limit = validateLimit(args.limit, MAX_CATALOG_RESULTS);
            const ownershipFilter = { $or: [{ sellerId: account.id }, { ownerId: account.id }] };
            const [totalProducts, products] = await Promise.all([
                db.collection("Products").countDocuments(ownershipFilter),
                db.collection("Products")
                    .find(
                        ownershipFilter,
                        { projection: { name: 1, brand: 1, price: 1, qty: 1, isAvailable: 1, category_id: 1 } },
                    )
                    .sort({ _id: -1 })
                    .limit(limit)
                    .toArray(),
            ]);
            return {
                totalProducts,
                products: products.map((product) => ({
                    name: safeText(product.name, 160),
                    brand: safeText(product.brand, 100),
                    category: safeText(product.category_id, 100),
                    price: Number(product.price) || 0,
                    inventory: Number(product.qty) || 0,
                    isAvailable: isProductAvailable(product),
                })),
                truncated: totalProducts > products.length,
            };
        }
        case "getMySellerTickets": {
            requireRole(account.role, ["seller"]);
            validateArguments(args, ["limit", "status"]);
            if (args.status !== undefined && !CHAT_TICKET_STATUSES.includes(args.status)) {
                throw new Error("The support ticket status filter is invalid.");
            }
            const limit = validateLimit(args.limit, MAX_TICKET_RESULTS);
            const ownedProducts = await db.collection("Products")
                .find(
                    { $or: [{ sellerId: account.id }, { ownerId: account.id }] },
                    { projection: { _id: 1 } },
                )
                .limit(500)
                .toArray();
            const productIds = ownedProducts.map((product) => product._id);
            const ownershipFilter = { $or: [{ productId: { $in: productIds } }, { sellerId: account.id }] };
            const filter = args.status
                ? { $and: [ownershipFilter, { status: getTicketStatusFilter(args.status) }] }
                : ownershipFilter;
            const tickets = await db.collection("SupportTickets")
                .find(
                    filter,
                    { projection: { subject: 1, productName: 1, status: 1, priority: 1, updatedAt: 1, createdAt: 1 } },
                )
                .sort({ updatedAt: -1, _id: -1 })
                .limit(limit)
                .toArray();
            return tickets.map((ticket) => ({
                subject: safeText(ticket.subject, 160),
                product: safeText(ticket.productName, 160),
                status: safeText(ticket.status, 40),
                priority: safeText(ticket.priority, 40),
                updatedAt: toIsoDate(ticket.updatedAt || ticket.createdAt),
            }));
        }
        case "getAdminSupportTickets": {
            requireRole(account.role, ["admin"]);
            validateArguments(args, ["limit", "status"]);
            if (args.status !== undefined && !CHAT_TICKET_STATUSES.includes(args.status)) {
                throw new Error("The support ticket status filter is invalid.");
            }
            const tickets = await db.collection("SupportTickets")
                .find(
                    args.status ? { status: getTicketStatusFilter(args.status) } : {},
                    { projection: { subject: 1, category: 1, productName: 1, status: 1, priority: 1, createdAt: 1, updatedAt: 1 } },
                )
                .sort({ updatedAt: -1, _id: -1 })
                .limit(validateLimit(args.limit, MAX_TICKET_RESULTS))
                .toArray();
            return tickets.map((ticket) => ({
                subject: safeText(ticket.subject, 160),
                category: safeText(ticket.category, 60),
                product: safeText(ticket.productName, 160),
                status: safeText(ticket.status, 40),
                priority: safeText(ticket.priority, 40),
                updatedAt: toIsoDate(ticket.updatedAt || ticket.createdAt),
            }));
        }
        case "getAdminOverview": {
            requireRole(account.role, ["admin"]);
            validateArguments(args, []);
            const [users, sellers, products, orders, ticketStatuses] = await Promise.all([
                db.collection("users").countDocuments({ role: "User" }),
                db.collection("users").countDocuments({ role: "Seller" }),
                db.collection("Products").countDocuments(),
                db.collection("Orders").countDocuments(),
                db.collection("SupportTickets").aggregate([
                    { $group: { _id: "$status", count: { $sum: 1 } } },
                    { $limit: 10 },
                ]).toArray(),
            ]);
            return {
                users,
                sellers,
                products,
                orders,
                supportTicketsByStatus: ticketStatuses.map((item) => ({
                    status: safeText(item._id, 40),
                    count: Number(item.count) || 0,
                })),
            };
        }
        default:
            throw new Error("This assistant tool is not available.");
    }
};

module.exports = { getAvailableTools, executeChatTool };
