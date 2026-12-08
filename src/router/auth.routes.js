let express = require("express")
const {   Signin, SignUp } = require("../controller/auth.controller")
const { RequestPasswordReset, ResetPassword, VerifyEmail } = require("../controller/account.controller")
const {
    loginRateLimit,
    passwordResetRequestRateLimit,
    passwordResetRateLimit,
    emailVerificationRateLimit,
} = require("../middleware/authRateLimit.middleware")
let router = express.Router()

router.post("/signup", SignUp)
router.post("/login", loginRateLimit, Signin)
router.post("/forgot-password", passwordResetRequestRateLimit, RequestPasswordReset)
router.post("/reset-password", passwordResetRateLimit, ResetPassword)
router.post("/verify-email", emailVerificationRateLimit, VerifyEmail)

module.exports = router;

