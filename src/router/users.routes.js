let express = require("express")
const { Authenticate, Authorize } = require("../middleware/auth.middleware")
const { FetchUserProfile, UpdateUserProfile, FetchAllUser, FetchSingleUser, UpdateAdminUser, ChangePassword } = require("../controller/users.controller")
const { GetAddresses, AddAddress, UpdateAddress, DeleteAddress, RequestEmailVerification } = require("../controller/account.controller")
const { emailVerificationRequestRateLimit } = require("../middleware/authRateLimit.middleware")
const {
    GetMySellerApplication,
    ApplyForSeller,
} = require("../controller/sellerApplications.controller")
let router = express.Router()
router.get("/profile", Authenticate, Authorize("User", "Seller", "Admin"), FetchUserProfile)
router.put("/profile", Authenticate, Authorize("User", "Seller", "Admin"), UpdateUserProfile)
router.get("/seller-application", Authenticate, GetMySellerApplication)
router.post("/seller-application", Authenticate, Authorize("User"), ApplyForSeller)
router.put("/changePassword", Authenticate, Authorize("User", "Seller", "Admin"), ChangePassword)
router.post("/email-verification/resend", Authenticate, Authorize("User", "Seller", "Admin"), emailVerificationRequestRateLimit, RequestEmailVerification)
router.get("/addresses", Authenticate, Authorize("User", "Seller", "Admin"), GetAddresses)
router.post("/addresses", Authenticate, Authorize("User", "Seller", "Admin"), AddAddress)
router.put("/addresses/:addressId", Authenticate, Authorize("User", "Seller", "Admin"), UpdateAddress)
router.delete("/addresses/:addressId", Authenticate, Authorize("User", "Seller", "Admin"), DeleteAddress)
router.get("/FetchAllUser", Authenticate, Authorize("Admin"), FetchAllUser)
router.get("/FetchSingleUser/:_id", Authenticate, Authorize("Admin"), FetchSingleUser)
router.patch("/admin/:_id", Authenticate, Authorize("Admin"), UpdateAdminUser)

module.exports = router