const { ObjectId } = require("mongodb");
const { ConnectDb } = require("../config/connectDb");
const { disconnectAccountSockets, withAccountAccessLock } = require("../services/socketService");

const getAccountId = (req) => req.user?._id || req.user?.id;

const GetMySellerApplication = async (req, res) => {
    try {
        const db = await ConnectDb();
        const account = await db.collection("users").findOne(
            { _id: new ObjectId(String(getAccountId(req))) },
            { projection: { role: 1, sellerApplication: 1 } },
        );
        if (!account) return res.status(404).send({ success: false, message: "Account not found" });
        return res.status(200).send({
            success: true,
            data: {
                role: account.role,
                application: account.sellerApplication || null,
                legacyApprovedSeller: account.role === "Seller" && !account.sellerApplication,
            },
        });
    } catch (error) {
        console.error("Failed to fetch seller application:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch seller application" });
    }
};

const ApplyForSeller = async (req, res) => {
    try {
        const shopName = typeof req.body.shopName === "string" ? req.body.shopName.trim() : "";
        const address = typeof req.body.address === "string" ? req.body.address.trim() : "";
        if (!shopName || shopName.length > 120 || !address || address.length > 300) {
            return res.status(400).send({ success: false, message: "Shop name and address are required" });
        }
        if (req.authAccount?.emailVerified === false) {
            return res.status(403).send({ success: false, code: "EMAIL_VERIFICATION_REQUIRED", message: "Verify your email address first" });
        }
        const db = await ConnectDb();
        const result = await db.collection("users").updateOne(
            {
                _id: new ObjectId(String(getAccountId(req))),
                role: "User",
                "sellerApplication.status": { $nin: ["pending", "approved", "suspended"] },
            },
            {
                $set: {
                    sellerApplication: {
                        shopName,
                        address,
                        status: "pending",
                        submittedAt: new Date(),
                    },
                },
            },
        );
        if (!result.matchedCount) {
            return res.status(409).send({ success: false, message: "An application is already pending or this account is already a seller" });
        }
        return res.status(201).send({ success: true, message: "Seller application submitted", data: { status: "pending" } });
    } catch (error) {
        console.error("Failed to submit seller application:", error.message);
        return res.status(500).send({ success: false, message: "Unable to submit seller application" });
    }
};

const GetSellerApplications = async (req, res) => {
    try {
        const allowed = ["pending", "approved", "rejected", "suspended"];
        const status = req.query.status;
        if (status && !allowed.includes(status)) {
            return res.status(400).send({ success: false, message: "Invalid application status" });
        }
        const filter = { "sellerApplication.status": status || { $exists: true } };
        const users = await (await ConnectDb()).collection("users").find(filter, {
            projection: {
                password: 0,
                passwordReset: 0,
                emailVerification: 0,
                "sellerApplication.token": 0,
            },
        }).sort({ "sellerApplication.submittedAt": -1 }).toArray();
        return res.status(200).send({ success: true, data: users });
    } catch (error) {
        console.error("Failed to fetch seller applications:", error.message);
        return res.status(500).send({ success: false, message: "Unable to fetch seller applications" });
    }
};

const UpdateSellerApplication = async (req, res) => {
    try {
        const { userId } = req.params;
        const { action, reason } = req.body;
        const validActions = ["approve", "reject", "suspend", "reactivate"];
        if (!ObjectId.isValid(userId)) return res.status(400).send({ success: false, message: "Invalid user ID" });
        if (!validActions.includes(action)) return res.status(400).send({ success: false, message: "Invalid application action" });
        if (reason !== undefined && (typeof reason !== "string" || reason.length > 500)) {
            return res.status(400).send({ success: false, message: "Reason must be at most 500 characters" });
        }

        const userObjectId = new ObjectId(userId);
        const now = new Date();
        const transitions = {
            approve: {
                filter: { role: "User", "sellerApplication.status": "pending" },
                update: { $set: { role: "Seller", "sellerApplication.status": "approved", "sellerApplication.reviewedAt": now, "sellerApplication.reviewedBy": req.user._id } },
            },
            reject: {
                filter: { role: "User", "sellerApplication.status": "pending" },
                update: { $set: { "sellerApplication.status": "rejected", "sellerApplication.reviewedAt": now, "sellerApplication.reviewedBy": req.user._id, "sellerApplication.rejectionReason": (reason || "").trim() } },
            },
            suspend: {
                filter: { role: "Seller", "sellerApplication.status": "approved" },
                update: { $set: { "sellerApplication.status": "suspended", "sellerApplication.suspendedAt": now, "sellerApplication.suspensionReason": (reason || "").trim() } },
            },
            reactivate: {
                filter: { role: "Seller", "sellerApplication.status": "suspended" },
                update: { $set: { "sellerApplication.status": "approved", "sellerApplication.reactivatedAt": now }, $unset: { "sellerApplication.suspensionReason": "" } },
            },
        };
        const transition = transitions[action];
        const result = await withAccountAccessLock(userObjectId, async () => {
            const users = (await ConnectDb()).collection("users");
            const updateResult = await users.updateOne(
                { _id: userObjectId, ...transition.filter },
                transition.update,
            );
            if (updateResult.matchedCount) disconnectAccountSockets(userObjectId);
            return updateResult;
        });
        if (!result.matchedCount) {
            return res.status(409).send({ success: false, message: "Application status changed; refresh and try again" });
        }
        return res.status(200).send({ success: true, message: "Seller application updated" });
    } catch (error) {
        console.error("Failed to update seller application:", error.message);
        return res.status(500).send({ success: false, message: "Unable to update seller application" });
    }
};

module.exports = { GetMySellerApplication, ApplyForSeller, GetSellerApplications, UpdateSellerApplication };
