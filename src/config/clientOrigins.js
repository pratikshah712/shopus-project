const LOCAL_CLIENT_ORIGINS = [
    "http://localhost:5173",
    "http://localhost:5174",
    "http://localhost:3000",
    "http://localhost:3001",
    "https://shopus-fullstack.onrender.com"
    
];

const getAllowedClientOrigins = () => {
    const configuredOrigins = (process.env.CLIENT_ORIGINS || "")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean);
    return [...new Set([...LOCAL_CLIENT_ORIGINS, ...configuredOrigins])];
};

module.exports = { getAllowedClientOrigins };
