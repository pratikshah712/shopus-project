const { ObjectId } = require("mongodb");
const bcrypt = require("bcrypt");
const { ConnectDb } = require("../config/connectDb");
const { createAndSendVerification } = require("../services/emailVerification");

let FetchUserProfile = async (req, res) => {
    try {
        let userId = req.user?._id || req.user?.id;

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Please login to view your profile",
            });
        }

        let db = await ConnectDb();
        let user = await db.collection("users").findOne(
            { _id: new ObjectId(userId.toString()) },
            { projection: { password: 0, passwordReset: 0, emailVerification: 0 } }
        );

        if (!user) {
            return res.status(404).send({
                success: false,
                message: "User not found",
            });
        }

        return res.status(200).send({
            success: true,
            message: "User profile fetched successfully",
            data: user
        })
    } catch (error) {
        console.log(error);
        return res.status(500).send({
            success: false,
            message: "Something went wrong while fetching the profile",
        });
    }
}

let UpdateUserProfile = async (req, res) => {
    try {
        let userId = req.user?._id || req.user?.id;

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Please login to update your profile",
            });
        }

        let { username, email, phone } = req.body;
        if (!username?.trim() || !email?.trim() || !phone?.trim()) {
            return res.status(400).send({
                success: false,
                message: "Username, email and phone are required",
            });
        }

        let normalizedEmail = email.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
            return res.status(400).send({
                success: false,
                message: "Please provide a valid email address",
            });
        }

        let db = await ConnectDb();
        let collection = db.collection("users");
        let objectUserId = new ObjectId(userId.toString());
        let existingUser = await collection.findOne({
            _id: { $ne: objectUserId },
            $or: [
                { email: normalizedEmail },
                { phone: phone.trim() },
            ],
        });

        if (existingUser) {
            return res.status(409).send({
                success: false,
                message: "Email or phone number is already in use",
            });
        }

        const emailChanged = normalizedEmail !== String(req.authAccount?.email || "").toLowerCase();
        let updates = {
            username: username.trim(),
            email: normalizedEmail,
            phone: phone.trim(),
        };
        if (emailChanged) {
            updates.emailVerified = false;
            updates.emailVerification = null;
        }
        ["lastName", "country", "address", "city", "postalCode"].forEach((field) => {
            if (typeof req.body[field] === "string") {
                updates[field] = req.body[field].trim();
            }
        });

        await collection.updateOne(
            { _id: objectUserId },
            { $set: updates }
        );

        let developmentVerificationUrl = "";
        if (emailChanged) {
            const userForVerification = { _id: objectUserId, email: normalizedEmail, emailVerified: false };
            try {
                const verification = await createAndSendVerification(collection, userForVerification);
                developmentVerificationUrl = verification.developmentVerificationUrl || "";
            } catch (error) {
                console.error("Email changed but verification email could not be sent:", error.code || error.name || "Error");
                return res.status(503).send({
                    success: false,
                    message: "Profile was updated, but email verification could not be sent. Request a verification email to continue.",
                });
            }
        }

        let updatedUser = await collection.findOne(
            { _id: objectUserId },
            { projection: { password: 0, passwordReset: 0, emailVerification: 0 } }
        );

        return res.status(200).send({
            success: true,
            message: "Profile updated successfully",
            data: updatedUser,
            ...(developmentVerificationUrl ? { developmentVerificationUrl } : {}),
        });
    } catch (error) {
        console.log(error);
        return res.status(500).send({
            success: false,
            message: "Something went wrong while updating the profile",
        });
    }
};

let FetchAllUser = async (req, res) => {
    try {
        let db = await ConnectDb()
        let collection = db.collection("users");
        let AllUser = await collection.find(
            { role: "User" },
            { projection: { password: 0, passwordReset: 0, emailVerification: 0 } }
        ).sort({ _id: -1 }).toArray();
        return res.status(200).send({ success: true, message: "Customers fetched successfully.", data: AllUser });
    } catch (error) {
        console.error("Failed to fetch customers:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch customers" });
    }
}
let FetchSingleUser = async (req, res) => {
    try {
        let { _id } = req.params;
        if (!ObjectId.isValid(_id)) {
            return res.status(400).send({ success: false, message: "Invalid user ID" });
        }
        let db = await ConnectDb();
        let collection = db.collection("users");
        let user = await collection.findOne({
            _id: new ObjectId(_id)
        }, { projection: { password: 0, passwordReset: 0, emailVerification: 0 } });
        if (!user) {
            return res.status(404).send({
                success: false,
                message: "User Not Found"
            });
        }
        return res.status(200).send({
            success: true,
            message: "User Details Fetched Successfully",
            data: user
        });

    } catch (error) {

        console.log(error);

        return res.status(500).send({
            success: false,
            message: "Something went wrong",
            error: error.message
        });
    }
};

const UpdateAdminUser = async (req, res) => {
    try {
        const { _id } = req.params;
        const { username, email, phone = "" } = req.body;
        if (!ObjectId.isValid(_id)) {
            return res.status(400).send({ success: false, message: "Invalid user ID" });
        }
        if (typeof username !== "string" || !username.trim() ||
            typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
            return res.status(400).send({ success: false, message: "A valid name and email are required" });
        }
        if (typeof phone !== "string") {
            return res.status(400).send({ success: false, message: "Phone must be a string" });
        }

        const db = await ConnectDb();
        const users = db.collection("users");
        const userId = new ObjectId(_id);
        const existingUser = await users.findOne({
            _id: { $ne: userId },
            email: email.trim().toLowerCase(),
        }, { projection: { _id: 1 } });
        if (existingUser) {
            return res.status(409).send({ success: false, message: "Email address is already in use" });
        }

        const result = await users.updateOne(
            { _id: userId, role: "User" },
            { $set: { username: username.trim(), email: email.trim().toLowerCase(), phone: phone.trim() } }
        );
        if (!result.matchedCount) {
            return res.status(404).send({ success: false, message: "Customer not found" });
        }
        const customer = await users.findOne(
            { _id: userId },
            { projection: { password: 0, passwordReset: 0, emailVerification: 0 } }
        );
        return res.status(200).send({
            success: true,
            message: "Customer updated successfully",
            data: customer,
        });
    } catch (error) {
        console.error("Failed to update customer:", error.message);
        return res.status(500).send({ success: false, message: "Unable to update customer" });
    }
};

let ChangePassword = async (req, res) => {
    try {
        let db = await ConnectDb();
        let collection = db.collection("users");

        let userId = req.user?._id || req.user?.id;
        let { currentPassword, newPassword, confirmPassword } = req.body;

        if (!userId || !ObjectId.isValid(userId.toString())) {
            return res.status(401).send({
                success: false,
                message: "Please login to change your password",
            });
        }

        if (!currentPassword || !newPassword || !confirmPassword) {
            return res.status(400).send({
                success: false,
                message: "Current password, new password and confirm password are required",
            });
        }

        if (newPassword.length < 6) {
            return res.status(400).send({
                success: false,
                message: "New password must be at least 6 characters long",
            });
        }

        if (newPassword !== confirmPassword) {
            return res.status(400).send({
                success: false,
                message: "New password and confirm password do not match",
            });
        }

        let user = await collection.findOne({
            _id: new ObjectId(userId.toString()),
        });

        if (!user) {
            return res.status(404).send({
                success: false,
                message: "User not found",
            });
        }

        let isCurrentPasswordValid = await bcrypt.compare(currentPassword, user.password);

        if (!isCurrentPasswordValid) {
            return res.status(400).send({
                success: false,
                message: "Current password is incorrect",
            });
        }

        if (currentPassword === newPassword) {
            return res.status(400).send({
                success: false,
                message: "New password must be different from the current password",
            });
        }

        let securePassword = await bcrypt.hash(newPassword, 10);

        await collection.updateOne(
            { _id: new ObjectId(userId.toString()) },
            { $set: { password: securePassword } }
        );

        return res.status(200).send({
            success: true,
            message: "Password updated successfully",
        });
    } catch (error) {
        console.log(error);
        return res.status(500).send({
            success: false,
            message: "Something went wrong while updating the password",
        });
    }
};


module.exports = {
    FetchUserProfile,
    UpdateUserProfile,
    FetchAllUser,
    FetchSingleUser,
    UpdateAdminUser,
    ChangePassword
};