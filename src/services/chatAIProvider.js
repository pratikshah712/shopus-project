const OpenAI = require("openai");

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1/";
const DEFAULT_OLLAMA_MODEL = "qwen3:4b";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
const DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen";

let providerClient;
let configuredClientKey;

const getProviderConfiguration = () => {
    const provider = process.env.CHAT_AI_PROVIDER?.trim().toLowerCase() || "ollama";
    if (!["ollama", "openai", "gemini"].includes(provider)) {
        throw new Error("Unsupported CHAT_AI_PROVIDER. Use ollama, openai, or gemini.");
    }

    if (provider === "ollama") {
        const baseUrl = process.env.OLLAMA_BASE_URL?.trim() || DEFAULT_OLLAMA_BASE_URL;
        const parsedBaseUrl = new URL(baseUrl);
        if (!["http:", "https:"].includes(parsedBaseUrl.protocol)) {
            throw new Error("OLLAMA_BASE_URL must use HTTP or HTTPS.");
        }
        return {
            provider,
            apiKey: "ollama",
            baseURL: baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
            model: process.env.OLLAMA_MODEL?.trim() || DEFAULT_OLLAMA_MODEL,
        };
    }

    if (provider === "gemini") {
        return {
            provider,
            apiKey: process.env.GEMINI_API_KEY?.trim() || "",
            baseURL: GEMINI_BASE_URL,
            model: process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
        };
    }

    return {
        provider,
        apiKey: process.env.OPENAI_API_KEY?.trim() || "",
        model: process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
    };
};

const getClient = (configuration) => {
    if (!configuration.apiKey) return null;
    const clientKey = JSON.stringify({
        provider: configuration.provider,
        apiKey: configuration.apiKey,
        baseURL: configuration.baseURL,
    });
    if (!providerClient || configuredClientKey !== clientKey) {
        providerClient = new OpenAI({
            apiKey: configuration.apiKey,
            maxRetries: configuration.provider === "gemini" ? 4 : 2,
            ...(configuration.baseURL ? { baseURL: configuration.baseURL } : {}),
        });
        configuredClientKey = clientKey;
    }
    return providerClient;
};

const getProviderFailureMessage = (status, code, provider, model) => {
    if (provider === "ollama") {
        if (status === 404) {
            return `Ollama model "${model}" is not available. Install it with "ollama pull ${model}", then try again.`;
        }
        if (status === 400) {
            return "Ollama rejected this request. Check that the selected model supports tool calling and is up to date.";
        }
        return "The local Ollama model could not process this request. Check the Ollama service and model, then try again.";
    }
    if (provider === "gemini") {
        if (status === 401 || status === 403) {
            return "Gemini rejected the configured API key. Check GEMINI_API_KEY in backend/.env.";
        }
        if (status === 429) {
            return "The Gemini API quota or rate limit was reached. Check the Google AI Studio project that owns GEMINI_API_KEY and try again later.";
        }
        if (status === 404) {
            return `The configured Gemini model "${model}" is unavailable to this API key. Check GEMINI_MODEL in backend/.env.`;
        }
        if (status === 400) {
            return "Gemini rejected the request. Check the backend terminal for sanitized API error details and confirm the model is available to this key.";
        }
        if (status === 503) {
            return "Gemini is experiencing high demand. The request was retried automatically, but the model is still unavailable. Wait a minute and try again, or configure another model available to your API key with GEMINI_MODEL.";
        }
        if (status >= 500) {
            return "The Gemini service is temporarily unavailable. Please try again shortly.";
        }
        return "Gemini couldn't respond just now. Please try again or contact support.";
    }
    if (status === 401 || status === 403) {
        return "OpenAI rejected the configured API key. Replace OPENAI_API_KEY in backend/.env with a valid key from your OpenAI account, then restart the backend.";
    }
    if (status === 429 && ["insufficient_quota", "credit_balance_exhausted"].includes(code)) {
        return "The OpenAI API project has run out of credits. Add API billing credits or enable billing for the project that owns this key, then try again. A ChatGPT subscription does not include API credits.";
    }
    if (status === 429) {
        return "The OpenAI API project or model reached its request or token rate limit. Wait for the limit window to reset. If this keeps happening, check the API project's Usage and Limits settings, billing status, and model limits; this is separate from a ChatGPT subscription.";
    }
    if (status === 404) {
        return "The configured OpenAI model was not found or is unavailable to this API project. Check OPENAI_MODEL in backend/.env.";
    }
    if (status === 400) {
        return "OpenAI rejected the request configuration. Check the configured model and API project access.";
    }
    if (status >= 500) {
        return "The OpenAI service is temporarily unavailable. Please try again shortly.";
    }
    return "The assistant couldn't respond just now. Please try again or contact support.";
};

const getProviderConnectionMessage = (provider) => {
    if (provider === "ollama") {
        return "Cannot reach Ollama. Start it on the backend host and check OLLAMA_BASE_URL.";
    }
    if (provider === "gemini") {
        return "Cannot reach the Gemini API right now. Check the backend's internet connection and try again.";
    }
    return "Cannot reach the AI provider right now. Please try again shortly.";
};

module.exports = {
    getProviderConfiguration,
    getClient,
    getProviderFailureMessage,
    getProviderConnectionMessage,
};
