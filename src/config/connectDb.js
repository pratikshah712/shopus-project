const { MongoClient } = require("mongodb");
const path = require("node:path");
require("dotenv").config({ path: path.resolve(__dirname, "..", "..", ".env") });

let clientPromise;

const ConnectDb = async () => {
    const url = process.env.MONGODB_URL;
    if (!url) {
        throw new Error("MONGODB_URL is not configured");
    }

    if (!clientPromise) {
        const client = new MongoClient(url, {
            connectTimeoutMS: 10000,
            serverSelectionTimeoutMS: 10000,
        });
        clientPromise = client.connect().catch((error) => {
            clientPromise = undefined;
            throw error;
        });
    }

    const client = await clientPromise;
    return client.db("ECOMMERCE");
};

module.exports = { ConnectDb };