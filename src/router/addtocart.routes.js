let express = require("express");
const { AddToCart, GetCart, DeleteSingleCartItem, ClearCart } = require("../controller/AddToCart.controller");
const { Authenticate, Authorize, RequireVerifiedEmail } = require("../middleware/auth.middleware");
let router = express.Router()

router.post("/AddToCart", Authenticate, Authorize("User"), RequireVerifiedEmail, AddToCart).get("/getcarts", Authenticate, Authorize("User"), GetCart)
router.delete(
    "/DeleteSingleCartItem/:productId",
    Authenticate,
    Authorize("User"),
    DeleteSingleCartItem
);
router.delete(
    "/ClearCart",
    Authenticate,
    Authorize("User"),
    ClearCart
);


module.exports = router;


