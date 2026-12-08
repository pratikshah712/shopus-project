  
let bcrypt = require("bcrypt");
let jwt = require("jsonwebtoken");
require("dotenv").config()
let Secrettoken = process.env.JWT_SECRET
const { ConnectDb } = require("../config/connectDb");
const { publishActivity } = require("../services/notificationService");
const { createAndSendVerification } = require("../services/emailVerification");


// insert data

let SignUp = async (req, res) => {
    try {
        let db = await ConnectDb()
        let collection = db.collection("users")
        let { username, phone, email, password, profile } = req.body;
        if (
            typeof username !== "string" ||
            typeof phone !== "string" ||
            typeof email !== "string" ||
            typeof password !== "string" ||
            typeof profile !== "string" ||
            !username.trim() ||
            username.trim().length > 100 ||
            !phone.trim() ||
            phone.trim().length > 30 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
            email.trim().length > 254 ||
            password.length < 8 ||
            password.length > 128 ||
            !profile.trim() ||
            profile.length > 2_000_000
        ) {
            return res.status(400).send({
                success: false,
                message: "Provide a valid name, email, phone, profile, and a password of 8–128 characters",
            })
        }

        let normalizedEmail = email.trim().toLowerCase();
        let existingUser = await collection.findOne({ $or: [{ email: normalizedEmail }, { phone: phone.trim() }] });

        if (existingUser) {
            return res.status(400).send({
                success: false,
                message: "Email or phone already exists"
            });
        }

        let securePassword = await bcrypt.hash(password, 10)

        let user = {
            username: username.trim(),
            phone: phone.trim(),
            email: normalizedEmail,
            password: securePassword,
            profile,
            role: "User",
            emailVerified: false,
        }

        let insertdata = await collection.insertOne(user)
        if (insertdata.acknowledged) {
            void publishActivity({
                db,
                type: "user.registered",
                sourceType: "user",
                sourceId: insertdata.insertedId,
                userId: insertdata.insertedId,
                admin: true,
                eventKey: "registered",
            });
            try {
                const verification = await createAndSendVerification(collection, { ...user, _id: insertdata.insertedId });
                return res.status(201).send({
                    success: true,
                    message: "Account created. Verify your email before checkout or seller application.",
                    emailVerificationRequired: true,
                    ...(verification.developmentVerificationUrl ? { developmentVerificationUrl: verification.developmentVerificationUrl } : {}),
                });
            } catch (error) {
                console.error("Account created but verification email could not be sent:", error.code || error.name || "Error");
                return res.status(503).send({
                    success: false,
                    accountCreated: true,
                    message: "Your account was created, but the verification email could not be sent. Please request another verification email.",
                });
            }
        }
    } catch (e) {
        return res.status(500).send({ success: false, message: "internal server error" })
    }
}

let Signin = async (req, res) => {
    try {
        let db = await ConnectDb();
        let collection = db.collection("users")

        let { email, password } = req.body;
        if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password) {
            return res.status(400).send({ success: false, message: "Email and password are required" });
        }

        let user = await collection.findOne({ email: email.trim().toLowerCase() })

        if (!user) {
            return res.status(400).send({ success: false, message: "invalid Details" });
        }
        let verifyUser = await bcrypt.compare(password, user.password);

        if (!verifyUser) {
            return res.status(400).send({ success: false, message: "invalid Details" });
        }

        let token = await jwt.sign({ "_id": user._id, "username": user.username, "email": user.email, "profile": user.profile, "phone": user.phone, "role": user.role, }, Secrettoken, { expiresIn: "4d" })

        return res.status(200).send({
            success: true,
            message: "Login Successfuly",
            token,
            role: user.role,
            emailVerified: user.emailVerified !== false,
        })
    } catch (e) {
        return res.status(500).send({ success: false, message: "internal server error." })
    }
}




module.exports = { Signin, SignUp  }