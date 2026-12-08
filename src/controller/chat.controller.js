const { ObjectId } = require("mongodb");
const OpenAI = require("openai");
const { ConnectDb } = require("../config/connectDb");
const { getAvailableTools, executeChatTool } = require("../services/chatTools");
const { getGeneralSystemPrompt, getSystemPrompt } = require("../services/chatKnowledge");
const { sanitizeText } = require("../services/chatSanitizer");
const {
    getProviderConfiguration,
    getClient,
    getProviderFailureMessage,
    getProviderConnectionMessage,
} = require("../services/chatAIProvider");

const MAX_MESSAGE_LENGTH = 2_000;
const MAX_CONTEXT_MESSAGES = 6;
const MAX_CONTEXT_CHARACTERS = 8_000;
const MAX_CONTEXT_CHARACTER_LIMIT = 16_000;
const MAX_TOOL_ROUNDS = 2;
const MAX_TOOL_CALLS_PER_ROUND = 4;
const MAX_TOOL_RESULT_CHARACTERS = 32_000;
const DIRECT_CATALOG_PAGE_SIZE = 20;
const MAX_CONVERSATIONS = 30;
const HISTORY_RETENTION_DAYS = 30;
const FALLBACK_MESSAGE = "I couldn't generate a useful response this time. Please try again with a little more detail.";

let indexesPromise;

const getBoundedInteger = (value, fallback, minimum, maximum) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback;
};

const getRetentionDays = () => getBoundedInteger(
    process.env.CHAT_HISTORY_RETENTION_DAYS,
    HISTORY_RETENTION_DAYS,
    1,
    365,
);

const ensureChatIndexes = async (db) => {
    if (!indexesPromise) {
        const conversations = db.collection("ChatConversations");
        const messages = db.collection("ChatMessages");
        indexesPromise = Promise.all([
            conversations.createIndex(
                { userId: 1, updatedAt: -1 },
                { name: "chat_conversations_owner_updated" },
            ),
            conversations.createIndex(
                { expiresAt: 1 },
                { expireAfterSeconds: 0, name: "chat_conversations_expiry" },
            ),
            messages.createIndex(
                { userId: 1, conversationId: 1, createdAt: 1 },
                { name: "chat_messages_owner_conversation" },
            ),
            messages.createIndex(
                { expiresAt: 1 },
                { expireAfterSeconds: 0, name: "chat_messages_expiry" },
            ),
            messages.createIndex(
                { userId: 1, requestId: 1 },
                {
                    unique: true,
                    partialFilterExpression: { requestId: { $type: "string" } },
                    name: "chat_messages_request_idempotency",
                },
            ),
        ]).catch((error) => {
            indexesPromise = undefined;
            throw error;
        });
    }
    return indexesPromise;
};

const getExpiry = (now = new Date()) => (
    new Date(now.getTime() + getRetentionDays() * 24 * 60 * 60 * 1000)
);

const sanitizeMessage = (value) => (
    typeof value === "string" ? sanitizeText(value, value.length).trim() : ""
);

const serializeToolResult = (result) => {
    const serialized = JSON.stringify(result);
    if (serialized.length <= MAX_TOOL_RESULT_CHARACTERS) return serialized;
    if (!Array.isArray(result)) {
        return JSON.stringify({ error: "The result is too large to include. Ask for a narrower request." });
    }

    const items = [];
    for (const item of result) {
        const candidate = JSON.stringify([...items, item]);
        if (candidate.length > MAX_TOOL_RESULT_CHARACTERS) break;
        items.push(item);
    }
    return JSON.stringify({ items, truncated: items.length < result.length });
};

const getDirectCatalogPage = (history) => {
    const latestMessage = history.at(-1);
    if (latestMessage?.role !== "user" || typeof latestMessage.content !== "string") return null;

    const previousAssistantMessage = history
        .slice(0, -1)
        .reverse()
        .find((entry) => entry.role === "assistant");
    const previousPage = typeof previousAssistantMessage?.content === "string"
        ? previousAssistantMessage.content.match(/^ShopUs (?:(available|unavailable) )?product catalog \(page (\d+) of (\d+);/i)
        : null;
    if (
        previousPage &&
        /^(?:(?:show\s+)?next(?:\s+page)?|more|show\s+more|continue)(?:\s+please)?[.! ]*$/i.test(latestMessage.content.trim())
    ) {
        return {
            availability: previousPage[1]?.toLowerCase() || "all",
            page: Number(previousPage[2]) + 1,
        };
    }

    const asksForAll = /\b(?:all|every|entire|full)\b/i.test(latestMessage.content);
    const mentionsProducts = /\bprod(?:ucts?|cts?|cuts?)\b|\bcatalog(?:ue)?\b/i.test(latestMessage.content);
    if (!asksForAll || !mentionsProducts) return null;

    const availability = /\b(?:unavailable|out of stock|not available)\b/i.test(latestMessage.content)
        ? "unavailable"
        : /\b(?:available|vailable|in stock)\b/i.test(latestMessage.content)
            ? "available"
            : "all";
    return { availability, page: 1 };
};

const formatCatalogPage = ({ totalProducts, page, pageSize, hasMore, products }, availability = "all") => {
    const totalPages = Math.ceil(totalProducts / pageSize);
    if (totalProducts === 0) {
        return availability === "all"
            ? "There are no products in the catalog right now."
            : `There are no ${availability} products in the catalog right now.`;
    }
    if (page > totalPages) {
        const label = availability === "all" ? "products" : `${availability} products`;
        return `You've reached the end of the ${label} list. There are ${totalProducts} ${label} across ${totalPages} page${totalPages === 1 ? "" : "s"}.`;
    }

    const lines = products.map((product, index) => {
        const price = product.price === null
            ? "price unavailable"
            : new Intl.NumberFormat("en-IN", {
                style: "currency",
                currency: "INR",
                maximumFractionDigits: 2,
            }).format(product.price);
        const stock = product.isAvailable
            ? `${product.availableUnits} in stock`
            : "out of stock";
        return `${(page - 1) * pageSize + index + 1}. ${product.name} — ${price} — ${stock}`;
    });

    return [
        `ShopUs ${availability === "all" ? "" : `${availability} `}product catalog (page ${page} of ${totalPages}; ${totalProducts} products):`,
        "",
        ...lines,
        ...(hasMore ? ["", 'Reply "next" to view the next page.'] : []),
    ].join("\n");
};

const boundContextHistory = (history) => {
    let remainingCharacters = getBoundedInteger(
        process.env.CHAT_AI_MAX_CONTEXT_CHARACTERS,
        MAX_CONTEXT_CHARACTERS,
        2_000,
        MAX_CONTEXT_CHARACTER_LIMIT,
    );
    const boundedHistory = [];
    for (let index = history.length - 1; index >= 0 && remainingCharacters > 0; index -= 1) {
        const entry = history[index];
        const content = typeof entry.content === "string" ? entry.content : "";
        if (content.length > remainingCharacters) {
            if (!boundedHistory.length) {
                boundedHistory.unshift({ ...entry, content: content.slice(-remainingCharacters) });
            }
            break;
        }
        boundedHistory.unshift(entry);
        remainingCharacters -= content.length;
    }
    return boundedHistory;
};

const getRelevantToolNames = (history, role) => {
    const text = history.at(-1)?.role === "user" ? history.at(-1).content : "";
    const shopusIntent = /\b(?:shop\s?us|prod(?:ucts?|cts?|cuts?)|catalog(?:ue)?|brands?|categories?|inventory|stock|seller|admin|marketplace|cart|wishlist|orders?|payments?|checkout|support|tickets?|shipping|delivery|returns?|refunds?|account|profile|buy|purchase|shopping)\b|\bfind\s+(?:me\s+)?(?:a|an|some|all|available|vailable)\s+\w+/i.test(text);
    if (!shopusIntent) return null;

    const names = new Set();
    const add = (...toolNames) => toolNames.forEach((name) => names.add(name));
    if (/\b(?:shop\s?us|website|site|browse|features?|how do i|how can i|where can i)\b/i.test(text)) {
        add("getWebsiteGuide");
    }
    if (/\b(?:prod(?:ucts?|cts?|cuts?)|catalog(?:ue)?|brand|category|categories|size|color|price|rating|buy|purchase|shopping)\b|\bfind\s+(?:me\s+)?(?:a|an|some|all|available|vailable)\s+\w+/i.test(text)) {
        add("getPublicProducts", "getProductDetails");
        if (/\b(?:brand|brands)\b/i.test(text)) add("getBrands");
        if (/\b(?:category|categories)\b/i.test(text)) add("getCategories");
    }
    if (/\b(?:payment|payments|checkout|cod|razorpay)\b/i.test(text)) add("getPaymentMethods");
    if (/\b(?:order|orders|tracking|track my)\b/i.test(text) && role === "user") {
        add("getMyOrders", "getMyOrderDetails");
    }
    if (/\b(?:cart|add .{0,30} cart)\b/i.test(text) && role === "user") {
        add("getMyCart", "addProductToCart", "getPublicProducts", "getProductDetails");
    }
    if (/\bwishlist\b/i.test(text) && role === "user") add("getMyWishlist");
    if (/\bprofile\b/i.test(text) && role === "user") add("getMyProfile");
    if (/\b(?:support|ticket|tickets)\b/i.test(text)) {
        if (role === "user") add("getMySupportTickets");
        if (role === "seller") add("getMySellerTickets");
        if (role === "admin") add("getAdminSupportTickets");
    }
    if (
        role === "seller" &&
        /\b(?:inventory|stock|my products|seller products|manage my products)\b/i.test(text)
    ) {
        add("getMySellerProducts");
    }
    if (
        role === "admin" &&
        /\b(?:overview|dashboard|marketplace|store totals|statistics|reports)\b/i.test(text)
    ) {
        add("getAdminOverview");
    }
    if (names.size === 0) add("getWebsiteGuide");
    return [...names];
};

const isValidRequestId = (value) => (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
);

const validateMessageBody = (body) => {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { error: "A valid message is required." };
    }
    const allowedKeys = ["message", "conversationId", "requestId"];
    if (Object.keys(body).some((key) => !allowedKeys.includes(key))) {
        return { error: "The request contains unsupported fields." };
    }
    if (typeof body.message !== "string" || body.message.length > MAX_MESSAGE_LENGTH) {
        return { error: `Messages must be between 1 and ${MAX_MESSAGE_LENGTH} characters.` };
    }
    const message = sanitizeMessage(body.message);
    if (!message) return { error: "Enter a message before sending." };
    if (!isValidRequestId(body.requestId)) {
        return { error: "A valid request ID is required." };
    }
    if (
        body.conversationId !== undefined &&
        (typeof body.conversationId !== "string" || !ObjectId.isValid(body.conversationId))
    ) {
        return { error: "Invalid conversation." };
    }
    return { message };
};

const getOwnedConversation = async (conversations, userId, conversationId, now) => {
    if (!ObjectId.isValid(conversationId)) return null;
    return conversations.findOne({
        _id: new ObjectId(conversationId),
        userId,
        expiresAt: { $gt: now },
    });
};

const genericFailure = (res, error, event) => {
    console.error(event, error?.name || "Error");
    return res.status(500).send({
        success: false,
        message: "Shopus Assistant is temporarily unavailable.",
    });
};

const ListChatHistory = async (req, res) => {
    try {
        const db = await ConnectDb();
        await ensureChatIndexes(db);
        const now = new Date();
        const conversations = await db.collection("ChatConversations")
            .find(
                { userId: req.chatAccount.id, expiresAt: { $gt: now } },
                { projection: { title: 1, createdAt: 1, updatedAt: 1 } },
            )
            .sort({ updatedAt: -1 })
            .limit(MAX_CONVERSATIONS)
            .toArray();
        return res.status(200).send({
            success: true,
            data: conversations.map((conversation) => ({
                id: String(conversation._id),
                title: conversation.title,
                createdAt: conversation.createdAt,
                updatedAt: conversation.updatedAt,
            })),
        });
    } catch (error) {
        return genericFailure(res, error, "Failed to fetch chat history:");
    }
};

const GetChatConversation = async (req, res) => {
    try {
        const db = await ConnectDb();
        await ensureChatIndexes(db);
        const now = new Date();
        const conversation = await getOwnedConversation(
            db.collection("ChatConversations"),
            req.chatAccount.id,
            req.params.conversationId,
            now,
        );
        if (!conversation) {
            return res.status(404).send({ success: false, message: "Conversation not found." });
        }

        const messages = await db.collection("ChatMessages")
            .find({
                userId: req.chatAccount.id,
                conversationId: conversation._id,
                expiresAt: { $gt: now },
            })
            .sort({ createdAt: 1 })
            .limit(100)
            .toArray();
        return res.status(200).send({
            success: true,
            data: {
                id: String(conversation._id),
                title: conversation.title,
                messages: messages
                    .filter((message) => ["user", "assistant"].includes(message.role))
                    .map((message) => ({
                        role: message.role,
                        content: message.content,
                        createdAt: message.createdAt,
                    })),
            },
        });
    } catch (error) {
        return genericFailure(res, error, "Failed to fetch a chat conversation:");
    }
};

const DeleteChatConversation = async (req, res) => {
    try {
        if (!ObjectId.isValid(req.params.conversationId)) {
            return res.status(404).send({ success: false, message: "Conversation not found." });
        }
        const db = await ConnectDb();
        await ensureChatIndexes(db);
        const conversationId = new ObjectId(req.params.conversationId);
        const result = await db.collection("ChatConversations").deleteOne({
            _id: conversationId,
            userId: req.chatAccount.id,
        });
        if (!result.deletedCount) {
            return res.status(404).send({ success: false, message: "Conversation not found." });
        }
        await db.collection("ChatMessages").deleteMany({
            conversationId,
            userId: req.chatAccount.id,
        });
        return res.status(200).send({ success: true, message: "Conversation cleared." });
    } catch (error) {
        return genericFailure(res, error, "Failed to delete a chat conversation:");
    }
};

const getDuplicateRequestResponse = async (messages, conversations, userId, requestId) => {
    const priorMessage = await messages.findOne({ userId, requestId, role: "user" });
    if (!priorMessage) return null;

    const [conversation, reply] = await Promise.all([
        conversations.findOne({ _id: priorMessage.conversationId, userId }),
        messages.findOne({
            userId,
            conversationId: priorMessage.conversationId,
            replyToRequestId: requestId,
            role: "assistant",
        }),
    ]);
    if (reply && conversation) {
        return {
            status: 200,
            body: {
                success: true,
                data: {
                    conversationId: String(conversation._id),
                    requestId,
                    response: reply.content,
                    createdAt: reply.createdAt,
                },
            },
        };
    }
    return {
        status: 409,
        body: { success: false, message: "This request is already being processed." },
    };
};

const callModel = async (client, model, provider, role, history, accountId, {
    onToken,
    onReset,
    onRequestStart,
    onProviderCall,
    onUsage,
    onToolCall,
    onToolExecution,
    signal,
} = {}) => {
    const controller = new AbortController();
    const defaultTimeout = provider === "ollama" || provider === "gemini" ? 120_000 : 25_000;
    const timeoutMs = getBoundedInteger(process.env.CHAT_AI_TIMEOUT_MS, defaultTimeout, 1_000, 180_000);
    let timedOut = false;
    const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    timeout.unref?.();
    const abortRequest = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abortRequest, { once: true });

    try {
        const catalogPage = getDirectCatalogPage(history);
        if (catalogPage) {
            const result = await executeChatTool({
                name: "getPublicProducts",
                args: {
                    availability: catalogPage.availability,
                    limit: DIRECT_CATALOG_PAGE_SIZE,
                    page: catalogPage.page,
                },
                account: { id: accountId, role },
            });
            const response = formatCatalogPage(result, catalogPage.availability);
            onToken?.(response);
            return response;
        }

        const relevantToolNames = getRelevantToolNames(history, String(role).toLowerCase());
        const systemPrompt = relevantToolNames ? getSystemPrompt(role) : getGeneralSystemPrompt(role);
        const messages = [
            {
                role: "system",
                content: provider === "ollama"
                    ? `${systemPrompt}\n\nKeep internal reasoning brief. /no_think`
                    : systemPrompt,
            },
            ...history.map((entry) => ({ role: entry.role, content: entry.content })),
        ];
        let toolRounds = 0;
        let totalToolCalls = 0;
        let finalResponseRequested = false;
        const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        const recordUsage = (providerUsage) => {
            if (!providerUsage) return;
            const promptTokens = Number(providerUsage.prompt_tokens ?? providerUsage.input_tokens);
            const completionTokens = Number(providerUsage.completion_tokens ?? providerUsage.output_tokens);
            const totalTokens = Number(providerUsage.total_tokens);
            if (![promptTokens, completionTokens, totalTokens].some(Number.isFinite)) return;
            usage.promptTokens += Number.isFinite(promptTokens) ? promptTokens : 0;
            usage.completionTokens += Number.isFinite(completionTokens) ? completionTokens : 0;
            usage.totalTokens += Number.isFinite(totalTokens)
                ? totalTokens
                : (Number.isFinite(promptTokens) ? promptTokens : 0) +
                  (Number.isFinite(completionTokens) ? completionTokens : 0);
            onUsage?.({ ...usage });
        };

        while (true) {
            if (toolRounds >= MAX_TOOL_ROUNDS && !finalResponseRequested) {
                messages.push({
                    role: "user",
                    content: "Answer the user's request now using only the verified tool results already in this conversation. If something is unavailable, say so plainly rather than guessing.",
                });
                finalResponseRequested = true;
            }
            const request = {
                model,
                messages,
                ...(provider === "gemini" ? { reasoning_effort: "low" } : {}),
                ...(provider === "gemini" ? {} : { temperature: 0.2 }),
                ...(onToken
                    ? {
                        stream: true,
                        ...(provider === "openai" ? { stream_options: { include_usage: true } } : {}),
                    }
                    : {}),
                ...(relevantToolNames && toolRounds < MAX_TOOL_ROUNDS
                    ? { tools: getAvailableTools(String(role).toLowerCase(), provider, relevantToolNames), tool_choice: "auto" }
                    : {}),
            };
            const defaultMaxTokens = 800;
            const maxTokensLimit = provider === "gemini" ? 4_096 : 1_600;
            const maxTokens = getBoundedInteger(process.env.CHAT_AI_MAX_OUTPUT_TOKENS, defaultMaxTokens, 100, maxTokensLimit);
            if (provider === "ollama" || provider === "gemini") request.max_tokens = maxTokens;
            else request.max_completion_tokens = maxTokens;

            if (toolRounds === 0) onRequestStart?.(JSON.stringify(request).length);
            let assistantMessage;
            const providerCallStartedAt = Date.now();
            let providerCallStatus = "success";
            try {
                const completion = await client.chat.completions.create(request, {
                    signal: controller.signal,
                    timeout: timeoutMs,
                });
                if (onToken) {
                    const content = [];
                    const toolCalls = new Map();
                    let streamUsage;
                    for await (const chunk of completion) {
                        if (chunk.usage) streamUsage = chunk.usage;
                        const delta = chunk.choices?.[0]?.delta;
                        if (typeof delta?.content === "string") {
                            content.push(delta.content);
                            onToken(delta.content);
                        }
                        for (const toolCall of delta?.tool_calls || []) {
                            const existing = toolCalls.get(toolCall.index) || {
                                id: "",
                                type: "function",
                                function: { name: "", arguments: "" },
                            };
                            existing.id += toolCall.id || "";
                            existing.function.name += toolCall.function?.name || "";
                            existing.function.arguments += toolCall.function?.arguments || "";
                            for (const extraContent of [toolCall.extra_content, toolCall.function?.extra_content]) {
                                if (!extraContent || typeof extraContent !== "object" || Array.isArray(extraContent)) continue;
                                const previousExtraContent = existing.extra_content || {};
                                existing.extra_content = { ...previousExtraContent, ...extraContent };
                                if (extraContent.google && typeof extraContent.google === "object" && !Array.isArray(extraContent.google)) {
                                    existing.extra_content.google = {
                                        ...(previousExtraContent.google || {}),
                                        ...extraContent.google,
                                    };
                                }
                            }
                            toolCalls.set(toolCall.index, existing);
                        }
                    }
                    recordUsage(streamUsage);
                    assistantMessage = {
                        role: "assistant",
                        content: content.join(""),
                        ...(toolCalls.size ? { tool_calls: [...toolCalls.values()] } : {}),
                    };
                } else {
                    recordUsage(completion.usage);
                    assistantMessage = completion.choices?.[0]?.message;
                }
            } catch (error) {
                providerCallStatus = timedOut || error instanceof OpenAI.APIConnectionTimeoutError
                    ? "timeout"
                    : signal?.aborted
                        ? "cancelled"
                        : typeof error.status === "number"
                            ? `http_${error.status}`
                            : "failure";
                throw error;
            } finally {
                onProviderCall?.({
                    round: toolRounds + 1,
                    durationMs: Date.now() - providerCallStartedAt,
                    status: providerCallStatus,
                });
            }
            if (!assistantMessage) {
                throw new Error("The AI provider returned an empty completion.");
            }
            if (!assistantMessage.tool_calls?.length) {
                return sanitizeMessage(assistantMessage.content).slice(0, 8_000) || FALLBACK_MESSAGE;
            }

            if (assistantMessage.content) onReset?.();
            if (toolRounds >= MAX_TOOL_ROUNDS) return FALLBACK_MESSAGE;
            toolRounds += 1;
            messages.push(assistantMessage);
            const remainingCalls = Math.max(0, MAX_TOOL_CALLS_PER_ROUND - totalToolCalls);
            const permittedCalls = assistantMessage.tool_calls.slice(0, remainingCalls);
            const toolResults = await Promise.all(permittedCalls.map(async (toolCall) => {
                onToolCall?.();
                const toolStartedAt = Date.now();
                let toolStatus = "success";
                let result;
                try {
                    const args = JSON.parse(toolCall.function.arguments || "{}");
                    result = await executeChatTool({
                        name: toolCall.function.name,
                        args,
                        account: { id: accountId, role },
                    });
                } catch (error) {
                    toolStatus = "failure";
                    console.error("Chat tool execution failed:", error.name || "Error");
                    result = { error: "This information could not be retrieved. Do not infer or invent it." };
                } finally {
                    onToolExecution?.({
                        durationMs: Date.now() - toolStartedAt,
                        status: toolStatus,
                    });
                }
                return {
                    role: "tool",
                    tool_call_id: toolCall.id,
                    content: serializeToolResult(result),
                };
            }));
            const rejectedCalls = assistantMessage.tool_calls.slice(remainingCalls);
            messages.push(...toolResults);
            messages.push(...rejectedCalls.map((toolCall) => ({
                role: "tool",
                tool_call_id: toolCall.id,
                content: JSON.stringify({ error: "Tool call limit reached. Do not infer or invent the missing information." }),
            })));
            totalToolCalls += permittedCalls.length;
        }
        return FALLBACK_MESSAGE;
    } catch (error) {
        if (timedOut) {
            throw new OpenAI.APIConnectionTimeoutError({
                message: `The ${provider} request timed out after ${timeoutMs} ms.`,
            });
        }
        throw error;
    } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abortRequest);
    }
};

const sendSseEvent = (res, event, data) => {
    if (res.destroyed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

const setSseHeaders = (res) => {
    res.status(200);
    res.set({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
};

const handleChatMessage = async (req, res, streaming) => {
    const validation = validateMessageBody(req.body);
    if (validation.error) {
        return res.status(400).send({ success: false, message: validation.error });
    }
    let providerConfiguration;
    try {
        providerConfiguration = getProviderConfiguration();
    } catch (error) {
        console.error("Chat AI provider configuration failed:", error.name || "Error");
        return res.status(503).send({
            success: false,
            message: "Shopus Assistant provider configuration is invalid. Check CHAT_AI_PROVIDER and its backend settings.",
        });
    }
    if (
        (providerConfiguration.provider === "openai" || providerConfiguration.provider === "gemini") &&
        !providerConfiguration.apiKey
    ) {
        return res.status(503).send({
            success: false,
            message: providerConfiguration.provider === "gemini"
                ? "Gemini is selected but GEMINI_API_KEY is missing from backend/.env."
                : "OpenAI is selected but OPENAI_API_KEY is missing from backend/.env.",
        });
    }
    const client = getClient(providerConfiguration);
    if (!client) {
        return res.status(503).send({
            success: false,
            message: "Shopus Assistant could not initialize its configured model provider.",
        });
    }
    const respondWithFailure = (status, message) => {
        if (streaming && res.headersSent) {
            if (!res.destroyed && !res.writableEnded) {
                sendSseEvent(res, "error", { message });
                res.end();
            }
            return;
        }
        res.status(status).send({ success: false, message });
    };

    let aiRequestLog;
    const logAIRequestEnd = (status) => {
        if (!aiRequestLog?.startedAt || aiRequestLog.ended) return;
        aiRequestLog.ended = true;
        console.info("[AI REQUEST END]", JSON.stringify({
            provider: aiRequestLog.provider,
            model: aiRequestLog.model,
            conversationId: aiRequestLog.conversationId,
            durationMs: Date.now() - aiRequestLog.startedAt,
            status,
            toolCalls: aiRequestLog.toolCalls,
            providerCalls: aiRequestLog.providerCalls,
            providerDurationMs: aiRequestLog.providerDurationMs,
            toolDurationMs: aiRequestLog.toolDurationMs,
            inputCharacters: aiRequestLog.inputCharacters,
            inputTokens: aiRequestLog.inputTokens ?? "unavailable",
        }));
    };

    let createdConversationId = null;
    let disconnectController;
    let requestMessages;
    let requestUserId;
    let requestConversationId;
    let requestUserMessageInserted = false;
    try {
        const db = await ConnectDb();
        await ensureChatIndexes(db);
        const conversations = db.collection("ChatConversations");
        const messages = db.collection("ChatMessages");
        const userId = req.chatAccount.id;
        requestMessages = messages;
        requestUserId = userId;
        const duplicate = await getDuplicateRequestResponse(messages, conversations, userId, req.body.requestId);
        if (duplicate) {
            if (streaming && duplicate.status === 200) {
                const { data } = duplicate.body;
                setSseHeaders(res);
                sendSseEvent(res, "meta", {
                    conversationId: data.conversationId,
                    requestId: data.requestId,
                });
                sendSseEvent(res, "delta", { text: data.response });
                sendSseEvent(res, "done", { createdAt: data.createdAt });
                return res.end();
            }
            return res.status(duplicate.status).send(duplicate.body);
        }

        const now = new Date();
        let conversation;
        if (req.body.conversationId) {
            conversation = await getOwnedConversation(
                conversations,
                userId,
                req.body.conversationId,
                now,
            );
            if (!conversation) {
                return res.status(404).send({ success: false, message: "Conversation not found." });
            }
        } else {
            const title = validation.message.replace(/\s+/g, " ").slice(0, 80);
            const result = await conversations.insertOne({
                userId,
                title,
                createdAt: now,
                updatedAt: now,
                expiresAt: getExpiry(now),
            });
            createdConversationId = result.insertedId;
            conversation = { _id: result.insertedId, title };
        }
        requestConversationId = conversation._id;

        try {
            await messages.insertOne({
                userId,
                conversationId: conversation._id,
                requestId: req.body.requestId,
                role: "user",
                content: validation.message,
                createdAt: now,
                expiresAt: getExpiry(now),
            });
            requestUserMessageInserted = true;
        } catch (error) {
            if (error.code === 11000) {
                if (createdConversationId) {
                    await conversations.deleteOne({ _id: createdConversationId, userId });
                }
                const prior = await getDuplicateRequestResponse(messages, conversations, userId, req.body.requestId);
                if (prior) return res.status(prior.status).send(prior.body);
            }
            throw error;
        }

        const history = await messages.find(
            {
                userId,
                conversationId: conversation._id,
                expiresAt: { $gt: now },
                role: { $in: ["user", "assistant"] },
            },
            { projection: { role: 1, content: 1 } },
        )
            .sort({ createdAt: -1 })
            .limit(MAX_CONTEXT_MESSAGES)
            .toArray();
        history.reverse();

        if (streaming) {
            setSseHeaders(res);
            sendSseEvent(res, "meta", {
                conversationId: String(conversation._id),
                requestId: req.body.requestId,
            });
            disconnectController = new AbortController();
            const abortOnDisconnect = () => {
                if (!res.writableEnded) disconnectController.abort();
            };
            req.once("aborted", abortOnDisconnect);
            res.once("close", abortOnDisconnect);
        }

        let modelUsage;
        const modelHistory = boundContextHistory(history);
        aiRequestLog = {
            provider: providerConfiguration.provider === "gemini"
                ? "Gemini"
                : `${providerConfiguration.provider[0].toUpperCase()}${providerConfiguration.provider.slice(1)}`,
            model: providerConfiguration.model,
            conversationId: String(conversation._id),
            inputTokens: undefined,
            toolCalls: 0,
            providerCalls: 0,
            providerDurationMs: 0,
            toolDurationMs: 0,
            ended: false,
        };
        const response = await callModel(
            client,
            providerConfiguration.model,
            providerConfiguration.provider,
            req.chatAccount.role,
            modelHistory,
            userId,
            {
                signal: disconnectController?.signal,
                onRequestStart: (inputCharacters) => {
                    aiRequestLog.startedAt = Date.now();
                    aiRequestLog.inputCharacters = inputCharacters;
                    console.info("[AI REQUEST START]", JSON.stringify({
                        provider: aiRequestLog.provider,
                        model: aiRequestLog.model,
                        conversationId: aiRequestLog.conversationId,
                        inputCharacters,
                        inputTokens: "unavailable",
                    }));
                },
                onProviderCall: ({ round, durationMs, status }) => {
                    aiRequestLog.providerCalls += 1;
                    aiRequestLog.providerDurationMs += durationMs;
                    console.info("[AI MODEL CALL END]", JSON.stringify({
                        provider: aiRequestLog.provider,
                        model: aiRequestLog.model,
                        conversationId: aiRequestLog.conversationId,
                        round,
                        durationMs,
                        status,
                    }));
                },
                onToolCall: () => {
                    aiRequestLog.toolCalls += 1;
                },
                onToolExecution: ({ durationMs }) => {
                    aiRequestLog.toolDurationMs += durationMs;
                },
                onToken: streaming
                    ? (text) => sendSseEvent(res, "delta", { text })
                    : undefined,
                onReset: streaming
                    ? () => sendSseEvent(res, "reset", {})
                    : undefined,
                onUsage: (usage) => {
                    modelUsage = usage;
                    if (Number.isFinite(usage.promptTokens)) {
                        aiRequestLog.inputTokens = usage.promptTokens;
                    }
                },
            },
        );
        logAIRequestEnd("success");
        const completedAt = new Date();
        await messages.insertOne({
            userId,
            conversationId: conversation._id,
            role: "assistant",
            content: response,
            replyToRequestId: req.body.requestId,
            createdAt: completedAt,
            expiresAt: getExpiry(completedAt),
            ...(modelUsage ? { usage: modelUsage } : {}),
        });
        await conversations.updateOne(
            { _id: conversation._id, userId },
            { $set: { updatedAt: completedAt, expiresAt: getExpiry(completedAt) } },
        );

        if (streaming) {
            sendSseEvent(res, "done", { createdAt: completedAt, response });
            return res.end();
        }
        return res.status(200).send({
            success: true,
            data: {
                conversationId: String(conversation._id),
                requestId: req.body.requestId,
                response,
                createdAt: completedAt,
            },
        });
    } catch (error) {
        const clientDisconnected = error instanceof OpenAI.APIUserAbortError && disconnectController?.signal.aborted;
        const requestStatus = clientDisconnected
            ? "cancelled"
            : error instanceof OpenAI.APIConnectionTimeoutError || error.name === "AbortError" || error.name === "APIConnectionTimeoutError"
                ? "timeout"
                : typeof error.status === "number"
                    ? `http_${error.status}`
                    : "failure";
        logAIRequestEnd(requestStatus);
        if (requestUserMessageInserted && requestMessages && requestConversationId) {
            try {
                const assistantReply = await requestMessages.findOne({
                    userId: requestUserId,
                    conversationId: requestConversationId,
                    replyToRequestId: req.body.requestId,
                    role: "assistant",
                });
                if (!assistantReply) {
                    await requestMessages.deleteOne({
                        userId: requestUserId,
                        conversationId: requestConversationId,
                        requestId: req.body.requestId,
                        role: "user",
                    });
                }
            } catch (cleanupError) {
                console.error("Failed to clean up an incomplete chat request:", cleanupError?.name || "Error");
            }
        }
        if (clientDisconnected) {
            console.info("Chat request cancelled because the client disconnected.");
            return;
        }
        if (
            error instanceof OpenAI.APIConnectionTimeoutError ||
            error.name === "AbortError" ||
            error.name === "APIConnectionTimeoutError"
        ) {
            const timeoutDetails = typeof error.message === "string"
                ? sanitizeText(error.message, 150)
                : "Provider request exceeded its timeout.";
            console.error("Chat AI request timed out:", providerConfiguration.provider, timeoutDetails);
            return respondWithFailure(503, providerConfiguration.provider === "ollama"
                ? "The local model took too long to respond. Try again after it has started, or increase CHAT_AI_TIMEOUT_MS."
                : "The assistant took too long to respond. Please try again.");
        }
        if (error instanceof OpenAI.APIUserAbortError) {
            console.error("Chat AI provider request was aborted before completion.");
            return respondWithFailure(503, "The assistant request was cancelled before it finished. Please try again.");
        }
        if (error instanceof OpenAI.APIConnectionError) {
            console.error("Chat AI provider connection failed:", providerConfiguration.provider, error.name);
            return respondWithFailure(503, getProviderConnectionMessage(providerConfiguration.provider));
        }
        if (error instanceof OpenAI.APIError) {
            const providerCode = typeof error.code === "string"
                ? sanitizeText(error.code, 60)
                : "unknown";
            const providerDetails = sanitizeText(
                typeof error.error?.message === "string" ? error.error.message : error.message,
                300,
            );
            const requestId = typeof error.requestID === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(error.requestID)
                ? error.requestID
                : "unavailable";
            console.error(
                "Chat AI provider request failed:",
                providerConfiguration.provider,
                error.status || error.name,
                providerCode,
                providerDetails,
                `requestId=${requestId}`,
            );
            return respondWithFailure(503, getProviderFailureMessage(
                error.status,
                error.code,
                providerConfiguration.provider,
                providerConfiguration.model,
            ));
        }
        if (streaming && res.headersSent) {
            console.error("Failed to process a streamed chat request:", error?.name || "Error");
            return respondWithFailure(500, "Shopus Assistant is temporarily unavailable.");
        }
        return genericFailure(res, error, "Failed to process a chat request:");
    }
};

const SendChatMessage = (req, res) => handleChatMessage(req, res, false);
const StreamChatMessage = (req, res) => handleChatMessage(req, res, true);

module.exports = {
    SendChatMessage,
    StreamChatMessage,
    ListChatHistory,
    GetChatConversation,
    DeleteChatConversation,
    validateMessageBody,
    getProviderFailureMessage,
    getProviderConfiguration,
    getProviderConnectionMessage,
    callModel,
};
