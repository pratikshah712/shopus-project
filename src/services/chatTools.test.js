const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");
const { ObjectId } = require("mongodb");

const calls = [];
const rateLimitCounts = new Map();
let simulateRateLimitDuplicate = false;
const orderId = new ObjectId("65f000000000000000000001");
const userId = new ObjectId("65f000000000000000000002");
const cartProductId = new ObjectId("65f000000000000000000004");
let currentRole = "User";
let currentSellerApplicationStatus = "approved";
let currentAccountState = {};
let simulateCart = false;
let cartProductStock = 3;
let cartDocument = null;
let publicProducts = [];
let publicProductCount = 0;
const cartProduct = {
    _id: cartProductId,
    name: "H&M Men's Loose Fit Sweatshirt",
    price: "599",
    isAvailable: true,
};

const fakeDb = {
    collection(name) {
        if (name === "ChatRateLimits") {
            return {
                createIndex: async () => "test-index",
                async findOneAndUpdate(filter) {
                    if (simulateRateLimitDuplicate) {
                        simulateRateLimitDuplicate = false;
                        rateLimitCounts.set(filter._id, 1);
                        const error = new Error("Concurrent upsert");
                        error.code = 11000;
                        throw error;
                    }
                    const count = (rateLimitCounts.get(filter._id) || 0) + 1;
                    rateLimitCounts.set(filter._id, count);
                    return { count };
                },
            };
        }
        return {
            findOne(filter, options) {
                calls.push({ name, operation: "findOne", filter, options });
                if (name === "users") return Promise.resolve({
                    _id: userId,
                    role: currentRole,
                    ...currentAccountState,
                    ...(String(currentRole).toLowerCase() === "seller" && currentSellerApplicationStatus
                        ? { sellerApplication: { status: currentSellerApplicationStatus } }
                        : {}),
                });
                if (simulateCart && name === "Products" && String(filter?._id) === String(cartProductId)) {
                    return Promise.resolve({ ...cartProduct, qty: cartProductStock });
                }
                if (simulateCart && name === "Cart") return Promise.resolve(cartDocument);
                if (name === "Orders") {
                    return Promise.resolve({
                        _id: orderId,
                        userId,
                        orderStatus: "placed",
                        paymentStatus: "pending",
                        paymentMethod: "cod",
                        total: 25,
                        billing: { email: "private@example.test" },
                        items: [{ name: "Sample", quantity: 1, price: 25 }],
                    });

                }
                return Promise.resolve(null);
            },
            find(filter, options) {
                const call = { name, operation: "find", filter, options };
                calls.push(call);
                let offset = 0;
                return {
                    sort() { return this; },
                    skip(value) {
                        call.skip = value;
                        offset = value;
                        return this;
                    },
                    limit(value) {
                        call.limit = value;
                        return this;
                    },
                    toArray: async () => (
                        name === "Products"
                            ? publicProducts.slice(offset, offset + (call.limit || publicProducts.length))
                            : []
                    ),
                };
            },
            createIndex: async () => "test-index",
            countDocuments(filter) {
                calls.push({ name, operation: "countDocuments", filter });
                return Promise.resolve(name === "Products" ? publicProductCount : 0);
            },
            aggregate(pipeline) {
                calls.push({ name, operation: "aggregate", pipeline });
                return { toArray: async () => [] };
            },
            deleteOne(filter) {
                calls.push({ name, operation: "deleteOne", filter });
                return Promise.resolve({ deletedCount: 0 });
            },
            deleteMany(filter) {
                calls.push({ name, operation: "deleteMany", filter });
                return Promise.resolve({ deletedCount: 0 });
            },
            updateOne(filter, update) {
                calls.push({ name, operation: "updateOne", filter, update });
                if (simulateCart && name === "Products" && update.$inc?.qty) {
                    const quantityChange = update.$inc.qty;
                    if (quantityChange < 0 && cartProductStock >= Math.abs(quantityChange)) {
                        cartProductStock += quantityChange;
                        return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
                    }
                    if (quantityChange > 0) {
                        cartProductStock += quantityChange;
                        return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
                    }
                    return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
                }
                return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
            },
            insertOne(document) {
                calls.push({ name, operation: "insertOne", document });
                if (simulateCart && name === "Cart") {
                    cartDocument = document;
                    return Promise.resolve({ acknowledged: true });
                }
                return Promise.resolve({ acknowledged: true });
            },
        };
    },
};

const connectDbPath = require.resolve("../config/connectDb");
const connectDbStub = new Module(connectDbPath);
connectDbStub.filename = connectDbPath;
connectDbStub.loaded = true;
connectDbStub.exports = { ConnectDb: async () => fakeDb };
require.cache[connectDbPath] = connectDbStub;

const { getAvailableTools, executeChatTool } = require("./chatTools");
const { getSystemPrompt } = require("./chatKnowledge");
const { getClient } = require("./chatAIProvider");
const {
    SendChatMessage,
    validateMessageBody,
    GetChatConversation,
    DeleteChatConversation,
    getProviderFailureMessage,
    getProviderConfiguration,
    getProviderConnectionMessage,
    callModel,
} = require("../controller/chat.controller");
const { chatRateLimit, chatHistoryRateLimit } = require("../middleware/chatRateLimit.middleware");

const createResponse = () => ({
    statusCode: null,
    body: null,
    status(code) {
        this.statusCode = code;
        return this;
    },
    send(body) {
        this.body = body;
        return this;
    },
});
const createRateLimitResponse = () => ({
    statusCode: null,
    headers: {},
    body: null,
    set(name, value) {
        this.headers[name] = value;
        return this;
    },
    status(code) {
        this.statusCode = code;
        return this;
    },
    send(body) {
        this.body = body;
        return this;
    },
});

test("assistant welcomes general prompts while keeping Shopus facts verified", () => {
    const prompt = getSystemPrompt("user");
    assert.match(prompt, /general-purpose conversational assistant/);
    assert.match(prompt, /general question, explanation, writing task, brainstorming/);
    assert.match(prompt, /Give useful, substantive answers/);
    assert.match(prompt, /current Shopus-specific facts, answer from verified application guidance and authorized tool results/);
    assert.match(prompt, /authenticated account's verified role is: user/);
    assert.match(prompt, /never refuse an all-products request just because the catalog is large/);
});

test("asks for a final answer after the tool-call limit using verified results", async () => {
    const toolCall = (id) => ({
        id,
        type: "function",
        function: { name: "getPublicProducts", arguments: '{"keyword":"phone"}' },
    });
    const completions = [
        { choices: [{ message: { role: "assistant", content: null, tool_calls: [toolCall("call_products_1")] } }] },
        { choices: [{ message: { role: "assistant", content: null, tool_calls: [toolCall("call_products_2")] } }] },
        { choices: [{ message: { role: "assistant", content: "I couldn't find matching products in the available catalog." } }] },
    ];
    const requests = [];
    const client = {
        chat: {
            completions: {
                async create(request) {
                    requests.push(request);
                    return completions.shift();
                },
            },
        },
    };

    const response = await callModel(
        client,
        "test-model",
        "ollama",
        "user",
        [{ role: "user", content: "Find phone products" }],
        String(userId),
    );

    assert.match(response, /available catalog/);
    assert.equal(requests.length, 3);
    assert.ok(requests[0].tools);
    assert.ok(requests[1].tools);
    assert.equal(requests[2].tools, undefined);
    assert.match(requests[2].messages.at(-1).content, /verified tool results/);
});

test("builds Gemini-compatible requests without unsupported sampling or schema constraints", async () => {
    let requestOptions;
    const client = {
        chat: {
            completions: {
                async create(options) {
                    requestOptions = options;
                    return { choices: [{ message: { role: "assistant", content: "Gemini response" } }] };
                },
            },
        },
    };

    const response = await callModel(
        client,
        "gemini-4-hydrogen",
        "gemini",
        "user",
        [{ role: "user", content: "Find products matching phone" }],
        String(userId),
    );

    const productTool = requestOptions.tools.find((tool) => tool.function.name === "getPublicProducts");
    assert.equal(response, "Gemini response");
    assert.equal(requestOptions.reasoning_effort, "low");
    assert.equal(requestOptions.temperature, undefined);
    assert.equal(requestOptions.messages[0].content.includes("/no_think"), false);
    assert.equal(productTool.function.parameters.additionalProperties, undefined);
    assert.equal(productTool.function.parameters.properties.keyword.maxLength, undefined);
});

test("keeps general prompts and follow-ups lean without Shopus tools", async () => {
    const requests = [];
    const client = {
        chat: {
            completions: {
                async create(options) {
                    requests.push(options);
                    return { choices: [{ message: { role: "assistant", content: "A helpful answer." } }] };
                },
            },
        },
    };
    const promptHistories = [
        [{ role: "user", content: "Hello" }],
        [{ role: "user", content: "What causes gravity?" }],
        [{ role: "user", content: "How do React hooks work?" }],
        [
            { role: "user", content: "How do React hooks work?" },
            { role: "assistant", content: "Hooks let function components use React features." },
            { role: "user", content: "Could you show an example?" },
        ],
    ];

    for (const history of promptHistories) {
        await callModel(client, "gemini-4-hydrogen", "gemini", "user", history, String(userId));
    }

    assert.equal(requests.length, 4);
    for (const request of requests) {
        assert.equal(request.tools, undefined);
        assert.ok(request.messages[0].content.length < getSystemPrompt("user").length);
        assert.ok(request.max_tokens <= 1_600);
    }
    assert.equal(requests[3].messages.at(-2).content, "Hooks let function components use React features.");
});

test("offers only relevant role-scoped tools for Shopus queries", async () => {
    const requests = [];
    const client = {
        chat: {
            completions: {
                async create(options) {
                    requests.push(options);
                    return { choices: [{ message: { role: "assistant", content: "Verified result." } }] };
                },
            },
        },
    };

    await callModel(
        client,
        "gemini-4-hydrogen",
        "gemini",
        "seller",
        [{ role: "user", content: "Show my products and inventory" }],
        String(userId),
    );
    await callModel(
        client,
        "gemini-4-hydrogen",
        "gemini",
        "admin",
        [{ role: "user", content: "Show the current marketplace overview" }],
        String(userId),
    );

    const sellerToolNames = requests[0].tools.map((tool) => tool.function.name);
    const adminToolNames = requests[1].tools.map((tool) => tool.function.name);
    assert.ok(sellerToolNames.includes("getMySellerProducts"));
    assert.ok(!sellerToolNames.includes("getAdminOverview"));
    assert.deepEqual(adminToolNames, ["getAdminOverview"]);
});

test("classifies an internally aborted provider request as a timeout", async () => {
    const OpenAI = require("openai");
    const originalTimeout = process.env.CHAT_AI_TIMEOUT_MS;
    process.env.CHAT_AI_TIMEOUT_MS = "1000";
    const client = {
        chat: {
            completions: {
                async create(request, { signal, timeout }) {
                    assert.equal(request.model, "gemini-4-hydrogen");
                    assert.equal(timeout, 1_000);
                    return new Promise((_, reject) => {
                        signal.addEventListener("abort", () => reject(new OpenAI.APIUserAbortError()), { once: true });
                    });
                },
            },
        },
    };

    const keepAlive = setTimeout(() => {}, 1_100);
    try {
        await assert.rejects(
            callModel(
                client,
                "gemini-4-hydrogen",
                "gemini",
                "user",
                [{ role: "user", content: "Explain gravity" }],
                String(userId),
            ),
            (error) => error instanceof OpenAI.APIConnectionTimeoutError && /1000 ms/.test(error.message),
        );
    } finally {
        clearTimeout(keepAlive);
        if (originalTimeout === undefined) delete process.env.CHAT_AI_TIMEOUT_MS;
        else process.env.CHAT_AI_TIMEOUT_MS = originalTimeout;
    }
});

test("lists the public catalog directly in pages and handles next-page follow-ups", async () => {
    const originalRole = currentRole;
    const originalProducts = publicProducts;
    const originalProductCount = publicProductCount;
    currentRole = "User";
    publicProductCount = 25;
    publicProducts = Array.from({ length: 25 }, (_, index) => ({
        _id: new ObjectId(),
        name: `Catalog product ${index + 1}`,
        price: String((index + 1) * 100),
        qty: 2,
        isAvailable: true,
    }));
    let modelCalls = 0;
    const client = {
        chat: {
            completions: {
                async create() {
                    modelCalls += 1;
                    throw new Error("All-product listing should not depend on the model.");
                },
            },
        },
    };

    try {
        const firstPage = await callModel(
            client,
            "test-model",
            "ollama",
            "user",
            [{ role: "user", content: "Give me all prodcuts lists" }],
            String(userId),
        );
        assert.match(firstPage, /page 1 of 2; 25 products/);
        assert.match(firstPage, /Catalog product 1/);
        assert.match(firstPage, /Catalog product 20/);
        assert.doesNotMatch(firstPage, /Catalog product 21/);
        assert.match(firstPage, /Reply "next"/);

        const secondPage = await callModel(
            client,
            "test-model",
            "ollama",
            "user",
            [
                { role: "user", content: "Give me all products" },
                { role: "assistant", content: firstPage },
                { role: "user", content: "next" },
            ],
            String(userId),
        );
        assert.match(secondPage, /page 2 of 2; 25 products/);
        assert.match(secondPage, /Catalog product 21/);
        assert.match(secondPage, /Catalog product 25/);
        assert.doesNotMatch(secondPage, /Reply "next"/);
        assert.equal(modelCalls, 0);
        assert.deepEqual(
            calls.filter((call) => call.name === "Products" && call.operation === "find").slice(-2).map((call) => call.skip),
            [0, 20],
        );

        calls.length = 0;
        const availablePage = await callModel(
            client,
            "test-model",
            "ollama",
            "user",
            [{ role: "user", content: "list all prodcts which are vailable in shopus project" }],
            String(userId),
        );
        assert.match(availablePage, /ShopUs available product catalog/);
        assert.match(availablePage, /25 products/);
        const availableFilter = calls.find((call) => call.name === "Products" && call.operation === "find").filter;
        assert.equal(availableFilter.$expr.$and.length, 2);
        assert.ok(availableFilter.$expr.$and.some((condition) => condition.$gt));
        assert.ok(availableFilter.$expr.$and.some((condition) => condition.$not));

        calls.length = 0;
        const nextAvailablePage = await callModel(
            client,
            "test-model",
            "ollama",
            "user",
            [
                { role: "user", content: "list all prodcts which are vailable in shopus project" },
                { role: "assistant", content: availablePage },
                { role: "user", content: "next" },
            ],
            String(userId),
        );
        assert.match(nextAvailablePage, /ShopUs available product catalog \(page 2 of 2/);
        const nextAvailableFilter = calls.find((call) => call.name === "Products" && call.operation === "find");
        assert.equal(nextAvailableFilter.skip, 20);
        assert.deepEqual(nextAvailableFilter.filter, availableFilter);
        assert.equal(modelCalls, 0);
    } finally {
        currentRole = originalRole;
        publicProducts = originalProducts;
        publicProductCount = originalProductCount;
    }
});

test("streams generated response tokens from the configured model", async () => {
    const client = {
        chat: {
            completions: {
                async create(options) {
                    assert.equal(options.stream, true);
                    return (async function* stream() {
                        yield { choices: [{ delta: { content: "React " } }] };
                        yield {
                            choices: [{ delta: { content: "uses components." } }],
                            usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
                        };
                    }());
                },
            },
        },
    };
    const chunks = [];
    const usage = [];
    const response = await callModel(
        client,
        "test-model",
        "ollama",
        "user",
        [{ role: "user", content: "What is React?" }],
        String(userId),
        {
            onToken: (chunk) => chunks.push(chunk),
            onUsage: (tokens) => usage.push(tokens),
        },
    );

    assert.equal(response, "React uses components.");
    assert.deepEqual(chunks, ["React ", "uses components."]);
    assert.deepEqual(usage, [{ promptTokens: 8, completionTokens: 5, totalTokens: 13 }]);
});

test("streams a final answer after combining streamed Shopus tool calls", async () => {
    const responses = [
        [
            { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_products", type: "function", function: { name: "getPublic", arguments: '{"keyword":' }, extra_content: { google: { thought_signature: "signature-from-gemini" } } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "Products", arguments: '"phone"}' } }] } }] },
        ],
        [
            { choices: [{ delta: { content: "No matching products were found." } }] },
        ],
    ];
    const requests = [];
    const client = {
        chat: {
            completions: {
                async create(options) {
                    requests.push(options);
                    const chunks = responses.shift();
                    return (async function* stream() {
                        for (const chunk of chunks) yield chunk;
                    }());
                },
            },
        },
    };
    const streamedText = [];
    calls.length = 0;
    const response = await callModel(
        client,
        "gemini-4-hydrogen",
        "gemini",
        "user",
        [{ role: "user", content: "Find a phone" }],
        String(userId),
        { onToken: (chunk) => streamedText.push(chunk) },
    );

    assert.equal(response, "No matching products were found.");
    assert.deepEqual(streamedText, ["No matching products were found."]);
    assert.ok(calls.some((call) => call.name === "Products" && call.operation === "find"));
    const assistantToolMessage = requests[1].messages.find((message) => message.tool_calls);
    assert.equal(assistantToolMessage?.role, "assistant");
    assert.equal(
        assistantToolMessage?.tool_calls[0].extra_content.google.thought_signature,
        "signature-from-gemini",
    );
});

test("registers private tools only for the verified role", () => {
    const userTools = getAvailableTools("user").map((tool) => tool.function.name);
    const sellerTools = getAvailableTools("seller").map((tool) => tool.function.name);
    const adminTools = getAvailableTools("admin").map((tool) => tool.function.name);

    assert.ok(userTools.includes("getMyOrders"));
    assert.ok(!userTools.includes("getAdminOverview"));
    assert.ok(userTools.includes("getPublicProducts"));
    assert.ok(userTools.includes("addProductToCart"));
    assert.ok(sellerTools.includes("getMySellerProducts"));
    assert.ok(sellerTools.includes("getPublicProducts"));
    assert.ok(!sellerTools.includes("addProductToCart"));
    assert.ok(!sellerTools.includes("getMyOrders"));
    assert.ok(adminTools.includes("getAdminOverview"));
    assert.ok(adminTools.includes("getAdminSupportTickets"));
    assert.ok(!userTools.includes("getAdminSupportTickets"));
    assert.ok(!sellerTools.includes("getAdminSupportTickets"));
    assert.ok(!adminTools.includes("addProductToCart"));
    assert.ok(!adminTools.includes("getMyOrders"));
});

test("constrains Gemini tool declarations to supported JSON schema fields", () => {
    const openAiProductTool = getAvailableTools("user").find((tool) => tool.function.name === "getPublicProducts");
    const geminiProductTool = getAvailableTools("user", "gemini").find((tool) => tool.function.name === "getPublicProducts");

    assert.equal(openAiProductTool.function.parameters.additionalProperties, false);
    assert.equal(openAiProductTool.function.parameters.properties.keyword.maxLength, 80);
    assert.equal(geminiProductTool.function.parameters.additionalProperties, undefined);
    assert.equal(geminiProductTool.function.parameters.properties.keyword.maxLength, undefined);
    assert.deepEqual(
        geminiProductTool.function.parameters.properties.availability.enum,
        ["available", "unavailable", "all"],
    );
    const geminiNoArgumentTool = getAvailableTools("user", "gemini")
        .find((tool) => tool.function.name === "getPaymentMethods");
    assert.equal(geminiNoArgumentTool.function.parameters.properties, undefined);
});

test("counts and lists only products owned by the authenticated seller", async () => {
    const originalRole = currentRole;
    const originalSellerApplicationStatus = currentSellerApplicationStatus;
    currentRole = "Seller";
    currentSellerApplicationStatus = "approved";
    calls.length = 0;
    try {
        const result = await executeChatTool({
            name: "getMySellerProducts",
            args: {},
            account: { id: userId, role: "seller" },
        });
        const countQuery = calls.find((call) => call.name === "Products" && call.operation === "countDocuments");
        const productQuery = calls.find((call) => call.name === "Products" && call.operation === "find");
        const ownershipFilter = { $or: [{ sellerId: userId }, { ownerId: userId }] };
        assert.deepEqual(countQuery.filter, ownershipFilter);
        assert.deepEqual(productQuery.filter, ownershipFilter);
        assert.deepEqual(result, { totalProducts: 0, products: [], truncated: false });
    } finally {
        currentRole = originalRole;
        currentSellerApplicationStatus = originalSellerApplicationStatus;
    }
});

test("Seller chatbot tools require an approved seller application", async () => {
    const originalRole = currentRole;
    const originalSellerApplicationStatus = currentSellerApplicationStatus;
    currentRole = "Seller";
    try {
        currentSellerApplicationStatus = "approved";
        const result = await executeChatTool({
            name: "getMySellerProducts",
            args: {},
            account: { id: userId, role: "seller" },
        });
        assert.deepEqual(result, { totalProducts: 0, products: [], truncated: false });

        for (const status of ["pending", "rejected", "suspended"]) {
            currentSellerApplicationStatus = status;
            await assert.rejects(
                executeChatTool({
                    name: "getMySellerProducts",
                    args: {},
                    account: { id: userId, role: "seller" },
                }),
                /Seller access is not approved/,
            );
        }
    } finally {
        currentRole = originalRole;
        currentSellerApplicationStatus = originalSellerApplicationStatus;
    }
});

test("normal User and Admin chatbot tools remain available", async () => {
    const originalRole = currentRole;
    try {
        currentRole = "User";
        const userProfile = await executeChatTool({
            name: "getMyProfile",
            args: {},
            account: { id: userId, role: "user" },
        });
        assert.equal(userProfile.role, "user");

        currentRole = "Admin";
        const adminOverview = await executeChatTool({
            name: "getAdminOverview",
            args: {},
            account: { id: userId, role: "admin" },
        });
        assert.equal(adminOverview.users, 0);
    } finally {
        currentRole = originalRole;
    }
});

test("chatbot tools reject accounts that became inactive", async () => {
    const originalRole = currentRole;
    const originalAccountState = currentAccountState;
    currentRole = "User";
    currentAccountState = { active: false };
    try {
        await assert.rejects(
            executeChatTool({
                name: "getMyProfile",
                args: {},
                account: { id: userId, role: "user" },
            }),
            /not available for your account/,
        );
    } finally {
        currentRole = originalRole;
        currentAccountState = originalAccountState;
    }
});

test("retrieves admin ticket summaries with an optional status filter", async () => {
    const originalRole = currentRole;
    currentRole = "Admin";
    calls.length = 0;
    try {
        await executeChatTool({
            name: "getAdminSupportTickets",
            args: { status: "open", limit: 20 },
            account: { id: userId, role: "admin" },
        });
        const ticketQuery = calls.find((call) => call.name === "SupportTickets" && call.operation === "find");
        assert.deepEqual(ticketQuery.filter, { status: "open" });
        assert.equal(ticketQuery.limit, 20);
        assert.equal(ticketQuery.options.projection.email, undefined);
        assert.equal(ticketQuery.options.projection.description, undefined);
        calls.length = 0;
        await executeChatTool({
            name: "getAdminSupportTickets",
            args: { status: "pending" },
            account: { id: userId, role: "admin" },
        });
        assert.deepEqual(
            calls.find((call) => call.name === "SupportTickets" && call.operation === "find").filter,
            { status: { $in: ["open", "in_progress"] } },
        );
        await assert.rejects(
            executeChatTool({
                name: "getAdminSupportTickets",
                args: { status: "bogus" },
                account: { id: userId, role: "admin" },
            }),
            /status filter is invalid/,
        );
    } finally {
        currentRole = originalRole;
    }
});

test("searches the website guide using the current role and requested topic", async () => {
    calls.length = 0;
    currentRole = "Seller";
    const sellerGuide = await executeChatTool({
        name: "getWebsiteGuide",
        args: { topic: "manage seller products" },
        account: { id: userId, role: "admin" },
    });

    assert.ok(sellerGuide.some((entry) => entry.title === "Seller area"));
    assert.ok(sellerGuide.every((entry) => entry.title !== "Administrator area"));
    assert.deepEqual(calls.map((call) => call.name), ["users"]);

    currentRole = "User";
    const customerGuide = await executeChatTool({
        name: "getWebsiteGuide",
        args: { topic: "payment methods" },
        account: { id: userId, role: "seller" },
    });
    assert.ok(customerGuide.some((entry) => entry.title === "Cart and checkout"));
    assert.ok(customerGuide.every((entry) => entry.title !== "Seller area"));

    currentRole = "Admin";
    const adminGuide = await executeChatTool({
        name: "getWebsiteGuide",
        args: { topic: "reports" },
        account: { id: userId, role: "user" },
    });
    assert.ok(adminGuide.some((entry) => entry.title === "Administrator area"));
    assert.ok(adminGuide.every((entry) => entry.title !== "Seller area"));

    const unknownGuide = await executeChatTool({
        name: "getWebsiteGuide",
        args: { topic: "loyalty rewards" },
        account: { id: userId, role: "admin" },
    });
    assert.equal(unknownGuide.found, false);

    currentRole = "User";
    const aboutGuide = await executeChatTool({
        name: "getWebsiteGuide",
        args: { topic: "about team and mission" },
        account: { id: userId, role: "user" },
    });
    assert.ok(aboutGuide.some((entry) => entry.title === "About Shopus"));
});

test("rechecks the current database role before running an admin tool", async () => {
    calls.length = 0;
    currentRole = "User";

    await assert.rejects(
        executeChatTool({
            name: "getAdminOverview",
            args: {},
            account: { id: userId, role: "seller" },
        }),
        /not available/,
    );
    assert.deepEqual(calls.map((call) => call.name), ["users"]);
});

test("retrieves the marketplace overview for an authorized admin", async () => {
    const originalRole = currentRole;
    currentRole = "Admin";
    calls.length = 0;
    try {
        const result = await executeChatTool({
            name: "getAdminOverview",
            args: {},
            account: { id: userId, role: "admin" },
        });

        assert.deepEqual(result, {
            users: 0,
            sellers: 0,
            products: 0,
            orders: 0,
            supportTicketsByStatus: [],
        });
        assert.ok(calls.some((call) => call.name === "SupportTickets" && call.operation === "aggregate"));
    } finally {
        currentRole = originalRole;
    }
});

test("filters order reads by the authenticated user and excludes billing data", async () => {
    calls.length = 0;
    currentRole = "User";
    const result = await executeChatTool({
        name: "getMyOrderDetails",
        args: { orderId: String(orderId) },
        account: { id: userId, role: "user" },
    });

    const orderQuery = calls.find((call) => call.name === "Orders");
    assert.equal(String(orderQuery.filter.userId), String(userId));
    assert.equal(String(orderQuery.filter._id), String(orderId));
    assert.equal(Object.hasOwn(result, "billing"), false);
    assert.equal(result.status, "placed");
});

test("rejects unsupported tool arguments", async () => {
    await assert.rejects(
        executeChatTool({
            name: "getMyOrders",
            args: { limit: 2, userId: String(userId) },
            account: { id: userId, role: "user" },
        }),
        /unsupported fields/,
    );
});

test("filters public products by strict price threshold and available inventory", async () => {
    calls.length = 0;
    const result = await executeChatTool({
        name: "getPublicProducts",
        args: { priceAbove: 50, onlyAvailable: true },
        account: { id: userId, role: "user" },
    });

    const productQuery = calls.find((call) => call.name === "Products" && call.operation === "find");
    assert.equal(productQuery.limit, 50);
    const convertField = (field) => ({
        $convert: { input: `$${field}`, to: "double", onError: null, onNull: null },
    });
    assert.deepEqual(productQuery.filter.$expr, {
        $and: [
            { $gt: [convertField("price"), 50] },
            { $gt: [{ $ifNull: [convertField("qty"), 0] }, 0] },
            {
                $not: [{
                    $in: [
                        { $toLower: { $convert: { input: "$isAvailable", to: "string", onError: "", onNull: "" } } },
                        ["false", "0"],
                    ],
                }],
            },
        ],
    });
    assert.deepEqual(result, {
        totalProducts: 0,
        page: 1,
        pageSize: 50,
        hasMore: false,
        products: [],
    });

    calls.length = 0;
    await executeChatTool({
        name: "getPublicProducts",
        args: { minPrice: 1, maxPrice: 5000 },
        account: { id: userId, role: "user" },
    });
    const rangeQuery = calls.find((call) => call.name === "Products" && call.operation === "find");
    const convertedPrice = { $convert: { input: "$price", to: "double", onError: null, onNull: null } };
    assert.deepEqual(rangeQuery.filter.$expr, {
        $and: [
            { $gte: [convertedPrice, 1] },
            { $lte: [convertedPrice, 5000] },
        ],
    });
    assert.equal(rangeQuery.limit, 50);

    calls.length = 0;
    await executeChatTool({
        name: "getPublicProducts",
        args: { limit: 12 },
        account: { id: userId, role: "user" },
    });
    assert.equal(calls.find((call) => call.name === "Products" && call.operation === "find").limit, 12);

    await assert.rejects(
        executeChatTool({
            name: "getPublicProducts",
            args: { limit: 51 },
            account: { id: userId, role: "user" },
        }),
        /between 1 and 50/,
    );

    calls.length = 0;
    await executeChatTool({
        name: "getPublicProducts",
        args: { keyword: "H&M sweatshirt", onlyAvailable: true },
        account: { id: userId, role: "user" },
    });
    const keywordQuery = calls.find((call) => call.name === "Products" && call.operation === "find");
    assert.deepEqual(keywordQuery.filter.$and, ["H&M", "sweatshirt"].map((term) => ({
        $or: ["name", "description", "color", "size"].map((field) => ({
            [field]: { $regex: term, $options: "i" },
        })),
    })));

    await assert.rejects(
        executeChatTool({
            name: "getPublicProducts",
            args: { priceAbove: "50" },
            account: { id: userId, role: "user" },
        }),
        /price threshold must be a non-negative number/,
    );
    await assert.rejects(
        executeChatTool({
            name: "getPublicProducts",
            args: { minPrice: 5000, maxPrice: 1 },
            account: { id: userId, role: "user" },
        }),
        /price minimum cannot exceed the maximum/,
    );
});

test("filters catalog attributes, resolves brand/category names, and supports unavailable products", async () => {
    calls.length = 0;
    await executeChatTool({
        name: "getPublicProducts",
        args: {
            keyword: "waterproof",
            brand: "Nike",
            category: "Shoes",
            color: "blue",
            size: "M",
            minPrice: 100,
            maxPrice: 5000,
            minRating: 4,
            maxRating: 5,
            minReviews: 10,
            maxReviews: 100,
            minStock: 1,
            maxStock: 20,
            minHeight: 10,
            maxHeight: 50,
            minWeight: 100,
            maxWeight: 1000,
            availability: "available",
        },
        account: { id: userId, role: "user" },
    });

    const brandLookup = calls.find((call) => call.name === "Brand" && call.operation === "find");
    const categoryLookup = calls.find((call) => call.name === "Cateogry" && call.operation === "find");
    const productQuery = calls.find((call) => call.name === "Products" && call.operation === "find");
    assert.deepEqual(brandLookup.filter, { BrandName: { $regex: "Nike", $options: "i" } });
    assert.deepEqual(categoryLookup.filter, { CateogryName: { $regex: "Shoes", $options: "i" } });
    assert.deepEqual(productQuery.filter.brand, { $in: ["Nike"] });
    assert.deepEqual(productQuery.filter.category_id, { $in: ["Shoes"] });
    assert.deepEqual(productQuery.filter.color, { $regex: "blue", $options: "i" });
    assert.deepEqual(productQuery.filter.size, { $regex: "(^|[,\\s/|])M($|[,\\s/|])", $options: "i" });

    const convertField = (field) => ({
        $convert: { input: `$${field}`, to: "double", onError: null, onNull: null },
    });
    const rangeValues = [
        ["price", 100, 5000],
        ["rating", 4, 5],
        ["reviews", 10, 100],
        ["qty", 1, 20],
        ["height", 10, 50],
        ["weight", 100, 1000],
    ];
    const numericConditions = rangeValues.flatMap(([field, min, max]) => [
        { $gte: [convertField(field), min] },
        { $lte: [convertField(field), max] },
    ]);
    numericConditions.push(
        { $gt: [{ $ifNull: [convertField("qty"), 0] }, 0] },
        {
            $not: [{
                $in: [
                    { $toLower: { $convert: { input: "$isAvailable", to: "string", onError: "", onNull: "" } } },
                    ["false", "0"],
                ],
            }],
        },
    );
    assert.deepEqual(productQuery.filter.$expr, { $and: numericConditions });

    calls.length = 0;
    await executeChatTool({
        name: "getPublicProducts",
        args: { availability: "unavailable" },
        account: { id: userId, role: "user" },
    });
    const unavailableQuery = calls.find((call) => call.name === "Products" && call.operation === "find");
    assert.deepEqual(unavailableQuery.filter.$expr, {
        $or: [
            { $lte: [{ $ifNull: [convertField("qty"), 0] }, 0] },
            {
                $in: [
                    { $toLower: { $convert: { input: "$isAvailable", to: "string", onError: "", onNull: "" } } },
                    ["false", "0"],
                ],
            },
        ],
    });
});

test("adds an explicitly requested available product only to the user's cart", async () => {
    const originalRole = currentRole;
    simulateCart = true;
    currentRole = "User";
    cartProductStock = 3;
    cartDocument = null;
    calls.length = 0;
    try {
        const product = await executeChatTool({
            name: "getProductDetails",
            args: { productId: String(cartProductId) },
            account: { id: userId, role: "user" },
        });
        assert.equal(product.productId, String(cartProductId));

        const result = await executeChatTool({
            name: "addProductToCart",
            args: { productId: String(cartProductId) },
            account: { id: userId, role: "user" },
        });

        assert.deepEqual(result, {
            added: true,
            product: "H&M Men's Loose Fit Sweatshirt",
            quantity: 1,
            unitPrice: 599,
            message: "Product added to your cart. The cart is not an order; checkout is still required.",
        });
        assert.equal(String(cartDocument.userId), String(userId));
        assert.equal(String(cartDocument.items[0].productId), String(cartProductId));
        assert.equal(cartDocument.items[0].quantity, 1);
        assert.equal(cartProductStock, 2);

        currentRole = "Seller";
        await assert.rejects(
            executeChatTool({
                name: "addProductToCart",
                args: { productId: String(cartProductId) },
                account: { id: userId, role: "seller" },
            }),
            /not available/,
        );
        assert.equal(cartProductStock, 2);
    } finally {
        simulateCart = false;
        currentRole = originalRole;
        cartDocument = null;
        cartProductStock = 3;
    }
});

test("validates request IDs and rejects identity or role supplied by the browser", () => {
    const requestId = "9975bd4a-f9f3-4ba2-9d50-0605347a9c02";
    assert.deepEqual(
        validateMessageBody({ message: "Track my order", requestId }),
        { message: "Track my order" },
    );
    assert.match(
        validateMessageBody({ message: "Hello", requestId, role: "admin" }).error,
        /unsupported fields/,
    );
    assert.match(
        validateMessageBody({ message: "  ", requestId }).error,
        /Enter a message/,
    );
    assert.match(
        validateMessageBody({ message: "Hello", requestId: "not-an-id" }).error,
        /request ID/,
    );
    assert.match(
        validateMessageBody({ message: "x".repeat(2001), requestId }).error,
        /characters/,
    );
});

test("defaults to local Ollama without requiring an OpenAI API key", () => {
    const original = {
        provider: process.env.CHAT_AI_PROVIDER,
        baseUrl: process.env.OLLAMA_BASE_URL,
        model: process.env.OLLAMA_MODEL,
        openAiKey: process.env.OPENAI_API_KEY,
    };
    delete process.env.CHAT_AI_PROVIDER;
    delete process.env.OLLAMA_BASE_URL;
    delete process.env.OLLAMA_MODEL;
    delete process.env.OPENAI_API_KEY;
    try {
        assert.deepEqual(getProviderConfiguration(), {
            provider: "ollama",
            apiKey: "ollama",
            baseURL: "http://127.0.0.1:11434/v1/",
            model: "qwen3:4b",
        });
    } finally {
        if (original.provider === undefined) delete process.env.CHAT_AI_PROVIDER;
        else process.env.CHAT_AI_PROVIDER = original.provider;
        if (original.baseUrl === undefined) delete process.env.OLLAMA_BASE_URL;
        else process.env.OLLAMA_BASE_URL = original.baseUrl;
        if (original.model === undefined) delete process.env.OLLAMA_MODEL;
        else process.env.OLLAMA_MODEL = original.model;
        if (original.openAiKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = original.openAiKey;
    }
});

test("allows OpenAI as an explicitly configured provider", () => {
    const original = {
        provider: process.env.CHAT_AI_PROVIDER,
        model: process.env.OPENAI_MODEL,
        apiKey: process.env.OPENAI_API_KEY,
    };
    process.env.CHAT_AI_PROVIDER = "openai";
    process.env.OPENAI_MODEL = "test-model";
    process.env.OPENAI_API_KEY = "test-api-key";
    try {
        const configuration = getProviderConfiguration();
        assert.equal(configuration.provider, "openai");
        assert.equal(configuration.model, "test-model");
        assert.equal(configuration.apiKey, "test-api-key");
        assert.equal(configuration.baseURL, undefined);
    } finally {
        if (original.provider === undefined) delete process.env.CHAT_AI_PROVIDER;
        else process.env.CHAT_AI_PROVIDER = original.provider;
        if (original.model === undefined) delete process.env.OPENAI_MODEL;
        else process.env.OPENAI_MODEL = original.model;
        if (original.apiKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = original.apiKey;
    }
});

test("allows Gemini through Google's OpenAI-compatible endpoint", () => {
    const original = {
        provider: process.env.CHAT_AI_PROVIDER,
        model: process.env.GEMINI_MODEL,
        apiKey: process.env.GEMINI_API_KEY,
    };
    process.env.CHAT_AI_PROVIDER = "gemini";
    process.env.GEMINI_MODEL = "test-gemini-model";
    process.env.GEMINI_API_KEY = "test-gemini-key";
    try {
        const configuration = getProviderConfiguration();
        assert.equal(configuration.provider, "gemini");
        assert.equal(configuration.model, "test-gemini-model");
        assert.equal(configuration.apiKey, "test-gemini-key");
        assert.equal(configuration.baseURL, "https://generativelanguage.googleapis.com/v1beta/openai/");
    } finally {
        if (original.provider === undefined) delete process.env.CHAT_AI_PROVIDER;
        else process.env.CHAT_AI_PROVIDER = original.provider;
        if (original.model === undefined) delete process.env.GEMINI_MODEL;
        else process.env.GEMINI_MODEL = original.model;
        if (original.apiKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = original.apiKey;
    }
});

test("retries Gemini overloads and gives an actionable temporary-unavailability message", () => {
    const client = getClient({
        provider: "gemini",
        apiKey: "test-gemini-key",
        baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    });

    assert.equal(client.maxRetries, 4);
    assert.match(
        getProviderFailureMessage(503, undefined, "gemini"),
        /high demand.*retried automatically.*GEMINI_MODEL/,
    );
});

test("rejects unknown providers and reports Ollama setup errors", () => {
    const original = process.env.CHAT_AI_PROVIDER;
    process.env.CHAT_AI_PROVIDER = "unknown";
    try {
        assert.throws(getProviderConfiguration, /Unsupported CHAT_AI_PROVIDER/);
    } finally {
        if (original === undefined) delete process.env.CHAT_AI_PROVIDER;
        else process.env.CHAT_AI_PROVIDER = original;
    }
    assert.match(getProviderFailureMessage(404, "model_not_found", "ollama", "qwen3:4b"), /ollama pull qwen3:4b/);
    assert.match(getProviderConnectionMessage("ollama"), /Cannot reach Ollama/);
});

test("explains how to configure OpenAI when its provider key is missing", async () => {
    const originalApiKey = process.env.OPENAI_API_KEY;
    const originalProvider = process.env.CHAT_AI_PROVIDER;
    process.env.CHAT_AI_PROVIDER = "openai";
    delete process.env.OPENAI_API_KEY;
    try {
        const requestId = "9975bd4a-f9f3-4ba2-9d50-0605347a9c02";
        const response = createResponse();
        await SendChatMessage({ body: { message: "What payment methods are available?", requestId } }, response);
        assert.equal(response.statusCode, 503);
        assert.match(response.body.message, /OPENAI_API_KEY is missing from backend\/\.env/);
    } finally {
        if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = originalApiKey;
        if (originalProvider === undefined) delete process.env.CHAT_AI_PROVIDER;
        else process.env.CHAT_AI_PROVIDER = originalProvider;
    }
});

test("explains how to configure Gemini when its provider key is missing", async () => {
    const originalApiKey = process.env.GEMINI_API_KEY;
    const originalProvider = process.env.CHAT_AI_PROVIDER;
    process.env.CHAT_AI_PROVIDER = "gemini";
    delete process.env.GEMINI_API_KEY;
    try {
        const requestId = "9975bd4a-f9f3-4ba2-9d50-0605347a9c02";
        const response = createResponse();
        await SendChatMessage({ body: { message: "Explain gravity", requestId } }, response);
        assert.equal(response.statusCode, 503);
        assert.match(response.body.message, /GEMINI_API_KEY is missing from backend\/\.env/);
    } finally {
        if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = originalApiKey;
        if (originalProvider === undefined) delete process.env.CHAT_AI_PROVIDER;
        else process.env.CHAT_AI_PROVIDER = originalProvider;
    }
});

test("explains when OpenAI rejects an invalid or unauthorized API key", () => {
    assert.match(getProviderFailureMessage(401), /OpenAI rejected the configured API key/);
    assert.match(getProviderFailureMessage(403), /OpenAI rejected the configured API key/);
    assert.match(getProviderFailureMessage(429, "insufficient_quota"), /run out of credits/);
    assert.match(getProviderFailureMessage(429, "credit_balance_exhausted"), /run out of credits/);
    assert.match(getProviderFailureMessage(429, "credit_balance_exhausted"), /does not include API credits/);
    assert.match(getProviderFailureMessage(429, "rate_limit_exceeded"), /request or token rate limit/);
    assert.match(getProviderFailureMessage(429, "rate_limit_exceeded"), /separate from a ChatGPT subscription/);
    assert.match(getProviderFailureMessage(404), /configured OpenAI model was not found/);
    assert.match(getProviderFailureMessage(400), /rejected the request configuration/);
    assert.match(getProviderFailureMessage(503), /OpenAI service is temporarily unavailable/);
    assert.match(getProviderFailureMessage(418), /couldn't respond just now/);
    assert.match(getProviderFailureMessage(401, undefined, "gemini"), /Gemini rejected the configured API key/);
    assert.match(getProviderFailureMessage(429, undefined, "gemini"), /Gemini API quota or rate limit/);
    assert.match(getProviderFailureMessage(404, undefined, "gemini", "test-model"), /test-model/);
    assert.match(getProviderConnectionMessage("gemini"), /Cannot reach the Gemini API/);
});

test("explains Ollama model errors without suggesting OpenAI billing", () => {
    assert.match(getProviderFailureMessage(404, "model_not_found", "ollama", "qwen3:4b"), /Ollama model/);
    assert.doesNotMatch(getProviderFailureMessage(404, "model_not_found", "ollama", "qwen3:4b"), /OpenAI|credits/);
});

test("redacts credentials, tokens, contact details, and card-like numbers", () => {
    const { sanitizeText } = require("./chatSanitizer");
    const result = sanitizeText("Bearer abc.def; api_key=secret; sk-proj-abcdefghijklmnopqrstuvwxyz12345; AIza12345678901234567890123456789012345; me@example.test; 4111111111111111; mongodb+srv://user:pass@host/db");
    assert.doesNotMatch(result, /abc\.def|secret|sk-proj-|AIza|me@example\.test|4111111111111111|mongodb\+srv:/);
});

test("uses generic not-found responses for another user's conversation", async () => {
    const conversationId = "65f000000000000000000003";
    calls.length = 0;
    const historyResponse = createResponse();
    await GetChatConversation({
        chatAccount: { id: userId },
        params: { conversationId },
    }, historyResponse);
    assert.equal(historyResponse.statusCode, 404);
    assert.deepEqual(
        calls.find((call) => call.name === "ChatConversations" && call.operation === "findOne").filter.userId,
        userId,
    );

    calls.length = 0;
    const deleteResponse = createResponse();
    await DeleteChatConversation({
        chatAccount: { id: userId },
        params: { conversationId },
    }, deleteResponse);
    assert.equal(deleteResponse.statusCode, 404);
    assert.deepEqual(
        calls.find((call) => call.name === "ChatConversations" && call.operation === "deleteOne").filter.userId,
        userId,
    );
    assert.equal(calls.some((call) => call.operation === "deleteMany"), false);
});

test("recovers from concurrent rate-limit counter upserts", async () => {
    rateLimitCounts.clear();
    simulateRateLimitDuplicate = true;
    let proceeded = false;
    const response = createRateLimitResponse();

    await chatRateLimit({
        chatAccount: { id: userId },
        ip: "127.0.0.1",
    }, response, () => {
        proceeded = true;
    });

    assert.equal(proceeded, true);
    assert.equal(response.statusCode, null);
});

test("rejects requests over the configured per-user rate limit", async () => {
    rateLimitCounts.clear();
    const originalUserLimit = process.env.CHAT_RATE_LIMIT_USER_MAX;
    const originalIpLimit = process.env.CHAT_RATE_LIMIT_IP_MAX;
    process.env.CHAT_RATE_LIMIT_USER_MAX = "1";
    process.env.CHAT_RATE_LIMIT_IP_MAX = "60";
    try {
        let proceeded = false;
        const request = { chatAccount: { id: userId }, ip: "127.0.0.1" };
        const firstResponse = createRateLimitResponse();
        await chatRateLimit(request, firstResponse, () => {
            proceeded = true;
        });
        assert.equal(proceeded, true);

        proceeded = false;
        const secondResponse = createRateLimitResponse();
        await chatRateLimit(request, secondResponse, () => {
            proceeded = true;
        });
        assert.equal(proceeded, false);
        assert.equal(secondResponse.statusCode, 429);
        assert.ok(secondResponse.headers["Retry-After"]);
    } finally {
        if (originalUserLimit === undefined) delete process.env.CHAT_RATE_LIMIT_USER_MAX;
        else process.env.CHAT_RATE_LIMIT_USER_MAX = originalUserLimit;
        if (originalIpLimit === undefined) delete process.env.CHAT_RATE_LIMIT_IP_MAX;
        else process.env.CHAT_RATE_LIMIT_IP_MAX = originalIpLimit;
    }
});

test("uses a separate quota for chat history endpoints", async () => {
    rateLimitCounts.clear();
    const originalHistoryLimit = process.env.CHAT_HISTORY_RATE_LIMIT_USER_MAX;
    process.env.CHAT_HISTORY_RATE_LIMIT_USER_MAX = "1";
    try {
        const request = { chatAccount: { id: userId }, ip: "127.0.0.1" };
        const firstResponse = createRateLimitResponse();
        await chatHistoryRateLimit(request, firstResponse, () => {});
        assert.equal(firstResponse.statusCode, null);

        const secondResponse = createRateLimitResponse();
        await chatHistoryRateLimit(request, secondResponse, () => {});
        assert.equal(secondResponse.statusCode, 429);

        let messageAllowed = false;
        const messageResponse = createRateLimitResponse();
        await chatRateLimit(request, messageResponse, () => {
            messageAllowed = true;
        });
        assert.equal(messageAllowed, true);
    } finally {
        if (originalHistoryLimit === undefined) delete process.env.CHAT_HISTORY_RATE_LIMIT_USER_MAX;
        else process.env.CHAT_HISTORY_RATE_LIMIT_USER_MAX = originalHistoryLimit;
    }
});
