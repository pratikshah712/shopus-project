let express = require("express")
const { AddProducts, FetchProducts, GetSellerProducts, SerchProducts, FetchSingleProduct, UpdateProducts, DeleteProducts } = require("../controller/products.controller")
const { Authenticate, Authorize, RequireVerifiedEmail } = require("../middleware/auth.middleware")
let router = express.Router()

router.post("/addProducts", Authenticate, Authorize("Seller", "Admin"), RequireVerifiedEmail, AddProducts)
    .get("/fetchProducts", FetchProducts)
    .get("/fetchSellerProducts", Authenticate, Authorize("Seller"), GetSellerProducts)
    .get("/search", SerchProducts)
    .get("/fetchSingleProducts/:_id", FetchSingleProduct)
    .put("/updateProduct/:_id", Authenticate, Authorize("Seller", "Admin"), RequireVerifiedEmail, UpdateProducts)
    .delete("/DeleteProducts/:id", Authenticate, Authorize("Seller", "Admin"), RequireVerifiedEmail, DeleteProducts)
    .get("/fetchProducts/:brand", FetchProducts)

module.exports = router

