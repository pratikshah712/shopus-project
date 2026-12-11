require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") })

let express = require("express")
let app = express();
let authRoutes = require("./router/auth.routes");
let brandRoutes = require("./router/brands.routes")
let CateogryRoutes = require("./router/category.routes")
let ProductsRoutes = require("./router/products.routes")
let UserRoutes = require("./router/users.routes")
let AddToCartRoutes = require("./router/addtocart.routes")
let AddToWishlist = require("./router/wishlist.routes")
let OrderRoutes = require("./router/order.routes")
let SupportTicketRoutes = require("./router/supportTickets.routes")
let ReviewsRoutes = require("./router/reviews.routes")
let AdminRoutes = require("./router/admin.routes")
let WebhookRoutes = require("./router/webhooks.routes")
let ChatRoutes = require("./router/chat.routes")
let IntelligenceRoutes = require("./router/intelligence.routes")
let cors = require("cors")
const { getAllowedClientOrigins } = require("./config/clientOrigins")

// ROUTES
app.get("/", (req, res) => {
    return res.status(200).send({ success: true, message: "Server Started" })
})

app.use(cors({
    origin: "https://shopus-project.onrender.com",
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
}));

app.use(express.json({
    limit: "1mb",
    verify: (req, _res, buffer) => {
        req.rawBody = Buffer.from(buffer);
    },
}));

app.use("/api/auth", authRoutes)
app.use("/api/ecommerce", brandRoutes)
app.use("/api/ecommerce", CateogryRoutes)
app.use("/api/ecommerce", ProductsRoutes)
app.use("/api/users", UserRoutes)
app.use("/api/user/Cart", AddToCartRoutes)
app.use("/api/user/wishlist",AddToWishlist)
app.use("/api/user/Orders", OrderRoutes)
app.use("/api/user/tickets", SupportTicketRoutes)
app.use("/api/reviews", ReviewsRoutes)
app.use("/api/admin", AdminRoutes)
app.use("/api/webhooks", WebhookRoutes)
app.use("/api/chat", ChatRoutes)
app.use("/api/intelligence", IntelligenceRoutes)
module.exports = app