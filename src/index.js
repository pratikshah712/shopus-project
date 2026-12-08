const path = require("node:path");
const http = require("node:http");
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

const app = require("./app");
const { startSalesReportScheduler } = require("./services/salesReportDelivery")
const { startCODStockRestorationRecovery } = require("./services/codStockRestoration")
const { ConnectDb } = require("./config/connectDb")
const { createSocketServer } = require("./services/socketService");
const PORT = process.env.PORT;

const server = http.createServer(app);
createSocketServer(server);
server.listen(PORT, () => {
    console.log("server Stareted");
    startSalesReportScheduler();
    startCODStockRestorationRecovery(ConnectDb);
})