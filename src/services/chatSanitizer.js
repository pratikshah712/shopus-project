const SENSITIVE_VALUE_PATTERNS = [
    [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]"],
    [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[token redacted]"],
    [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, "[API key redacted]"],
    [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[API key redacted]"],
    [/\bAKIA[0-9A-Z]{16}\b/g, "[API key redacted]"],
    [/mongodb(?:\+srv)?:\/\/[^\s]+/gi, "[database URL redacted]"],
    [/\b(?:password|passcode|api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|secret|otp|cvv)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "[credential redacted]"],
    [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email redacted]"],
    [/\+\d[\d\s().-]{7,}\d/g, "[phone redacted]"],
    [/\b\d{3}[-. ]?\d{3}[-. ]?\d{4}\b/g, "[phone redacted]"],
    [/\b\d{13,19}\b/g, "[number redacted]"],
];

const sanitizeText = (value, maxLength = 400) => {
    if (typeof value !== "string") return "";
    let sanitized = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
    for (const [pattern, replacement] of SENSITIVE_VALUE_PATTERNS) {
        sanitized = sanitized.replace(pattern, replacement);
    }
    return sanitized.slice(0, maxLength);
};

module.exports = { sanitizeText };
