let express = require("express")
const { addCategory, FetchCategory, DeleteCategory, Updatecategory } = require("../controller/category.controller")
const { Authenticate, Authorize } = require("../middleware/auth.middleware")
const { FetchProducts, CategoryWiseProducts } = require("../controller/products.controller")
let router = express.Router()

router.post("/addCategory", Authenticate, Authorize("Admin"), addCategory).get("/fetchcategory", FetchCategory).delete("/deleteCategory/:_id", Authenticate, Authorize("Admin"), DeleteCategory)
router.get("/fetchProductsByCategory/:id", CategoryWiseProducts).put("/Updatecategory/:_id", Authenticate, Authorize("Admin"), Updatecategory)
module.exports = router