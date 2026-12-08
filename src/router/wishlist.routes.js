let express = require("express")
const { Authenticate, Authorize } = require("../middleware/auth.middleware")
const { Addwishlist, Getwishlist } = require("../controller/wishlist.controller")
let router = express.Router()
router.post("/Addwishlist", Authenticate, Authorize("User"), Addwishlist).get("/Getwishlist", Authenticate, Authorize("User"), Getwishlist)

module.exports = router