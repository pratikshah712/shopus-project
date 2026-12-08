let express = require("express")
const { addBrand, FetchBrands, DeleteBrands, updateBrand } = require("../controller/brand.controller")
const { Authorize, Authenticate } = require("../middleware/auth.middleware");
const { FetchProducts, BrandWiseProducts } = require("../controller/products.controller");




let router = express.Router()

router.post("/addBrands", Authenticate, Authorize("Admin"), addBrand)
    .get("/fetchBrands", FetchBrands)
    .delete("/deleteBrands/:BrandId", Authenticate, Authorize("Admin"), DeleteBrands)
    .get("/BrandWiseProducts/:id", BrandWiseProducts)
    .put("/updateBrand/:_id", Authenticate, Authorize("Admin"), updateBrand)
module.exports = router