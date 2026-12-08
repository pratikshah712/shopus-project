const {
    getClient,
    getProviderConfiguration,
    getProviderConnectionMessage,
    getProviderFailureMessage,
} = require("./chatAIProvider");
const { sanitizeText } = require("./chatSanitizer");
const { getIntelligenceContext } = require("./intelligenceService");

const MAX_QUESTION_CHARACTERS = 500;
const MAX_HISTORY_MESSAGES = 6;
const MAX_HISTORY_CHARACTERS = 4_000;
const MAX_CONTEXT_CHARACTERS = 12_000;

const getBoundedInteger = (value, fallback, minimum, maximum) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) ? Math.min(Math.max(parsed, minimum), maximum) : fallback;
};

const validateQuestion = (question) => {
    if (typeof question !== "string" || !question.trim() || question.trim().length > MAX_QUESTION_CHARACTERS) {
        const error = new Error(`Question must contain 1 to ${MAX_QUESTION_CHARACTERS} characters.`);
        error.statusCode = 400;
        throw error;
    }
    return sanitizeText(question.trim(), MAX_QUESTION_CHARACTERS);
};

const validateHistory = (history) => {
    if (history === undefined) return [];
    if (!Array.isArray(history) || history.length > MAX_HISTORY_MESSAGES) {
        const error = new Error(`Conversation history is limited to ${MAX_HISTORY_MESSAGES} messages.`);
        error.statusCode = 400;
        throw error;
    }
    let remaining = MAX_HISTORY_CHARACTERS;
    return history.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
            Object.keys(entry).some((key) => !["role", "content"].includes(key)) ||
            !["user", "assistant"].includes(entry.role) ||
            typeof entry.content !== "string" ||
            !entry.content.trim() ||
            entry.content.length > 1_000) {
            const error = new Error("Conversation history contains an invalid message.");
            error.statusCode = 400;
            throw error;
        }
        const content = sanitizeText(entry.content.trim(), 1_000);
        if (content.length > remaining) {
            const error = new Error("Conversation history exceeds the allowed size.");
            error.statusCode = 400;
            throw error;
        }
        remaining -= content.length;
        return { role: entry.role, content };
    });
};

const compactContext = (context) => {
    const compact = { ...context };
    for (const key of ["salesTrend", "dailyTrend", "monthlySpending"]) {
        if (Array.isArray(compact[key]) && compact[key].length > 45) {
            compact[key] = compact[key].slice(-45);
        }
    }
    for (const key of ["topProducts", "topSellers", "categorySales", "productPerformance", "lowStockProducts", "frequentCategories"]) {
        if (Array.isArray(compact[key]) && compact[key].length > 10) {
            compact[key] = compact[key].slice(0, 10);
        }
    }
    return compact;
};

const getSystemPrompt = (role, data) => [
    "You are the ShopUs business intelligence assistant.",
    `The authenticated account role is ${role}.`,
    "Answer only from the verified JSON analytics snapshot below. It contains data the backend has already permission-checked for this account.",
    "Never invent or estimate business metrics, order counts, products, sellers, causes, or customer data. If a requested metric is absent, say it is unavailable.",
    "For questions about causes of a change, describe only observed correlations and state that the data cannot establish a cause.",
    "Do not request or reveal credentials, addresses, contact details, or data belonging to another account.",
    "Keep the answer concise and explain currency amounts in INR.",
    `Verified analytics snapshot: ${data}`,
].join("\n");

const askIntelligenceQuestion = async ({ account, question, history = [], period }) => {
    const safeQuestion = validateQuestion(question);
    const safeHistory = validateHistory(history);
    const providerConfiguration = getProviderConfiguration();
    if (
        (providerConfiguration.provider === "openai" || providerConfiguration.provider === "gemini") &&
        !providerConfiguration.apiKey
    ) {
        const error = new Error(providerConfiguration.provider === "gemini"
            ? "Gemini is selected but GEMINI_API_KEY is missing from backend/.env."
            : "OpenAI is selected but OPENAI_API_KEY is missing from backend/.env.");
        error.statusCode = 503;
        throw error;
    }
    const client = getClient(providerConfiguration);
    if (!client) {
        const error = new Error("The configured AI provider could not be initialized.");
        error.statusCode = 503;
        throw error;
    }

    const context = compactContext(await getIntelligenceContext(account, period));
    const serializedContext = JSON.stringify(context);
    if (serializedContext.length > MAX_CONTEXT_CHARACTERS) {
        const error = new Error("Analytics data is too large to safely send to the assistant.");
        error.statusCode = 503;
        throw error;
    }

    const messages = [
        { role: "system", content: getSystemPrompt(account.role, serializedContext) },
        ...safeHistory,
        { role: "user", content: safeQuestion },
    ];
    const maxTokens = getBoundedInteger(process.env.CHAT_AI_MAX_OUTPUT_TOKENS, 500, 100, 1_600);
    const request = {
        model: providerConfiguration.model,
        messages,
        ...(providerConfiguration.provider === "gemini" ? { reasoning_effort: "low" } : { temperature: 0.1 }),
    };
    if (providerConfiguration.provider === "ollama" || providerConfiguration.provider === "gemini") {
        request.max_tokens = maxTokens;
    } else {
        request.max_completion_tokens = maxTokens;
    }

    const timeoutMs = getBoundedInteger(process.env.CHAT_AI_TIMEOUT_MS, 45_000, 1_000, 120_000);
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const completion = await client.chat.completions.create(request, {
            signal: controller.signal,
            timeout: timeoutMs,
        });
        const answer = completion.choices?.[0]?.message?.content;
        if (typeof answer !== "string" || !answer.trim()) {
            throw new Error("The AI provider returned an empty answer.");
        }
        return {
            answer: sanitizeText(answer.trim(), 4_000),
            provider: providerConfiguration.provider,
        };
    } catch (error) {
        if (error.status || error instanceof Error) {
            console.error("Intelligence AI request failed:", {
                provider: providerConfiguration.provider,
                status: error.status || null,
                code: error.code || error.name || "Error",
                durationMs: Date.now() - startedAt,
            });
        }
        const wrapped = new Error(error.status
            ? getProviderFailureMessage(error.status, error.code, providerConfiguration.provider, providerConfiguration.model)
            : getProviderConnectionMessage(providerConfiguration.provider));
        wrapped.statusCode = 503;
        throw wrapped;
    } finally {
        clearTimeout(timeout);
    }
};

module.exports = {
    MAX_QUESTION_CHARACTERS,
    MAX_HISTORY_MESSAGES,
    validateQuestion,
    validateHistory,
    askIntelligenceQuestion,
};
