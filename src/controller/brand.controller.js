const { ObjectId } = require("mongodb")
const { ConnectDb } = require("../config/connectDb")

const isValidObjectId = (value) => typeof value === "string" && /^[a-f\d]{24}$/i.test(value);

const addBrand = async (req, res) => {
    try {
        let db = await ConnectDb()
        let collection = db.collection("Brand")
        let { BrandName, Descriptin, imgUrl } = req.body
        if (typeof BrandName !== "string" || !BrandName.trim() || typeof imgUrl !== "string" || !imgUrl.trim()) {
            return res.status(400).send({ success: false, message: "All Fields Are Required" })

        }
        if (BrandName.trim().length > 100) {
            return res.status(400).send({ success: false, message: "Brand name must be 100 characters or fewer" });
        }
        try {
            const imageUrl = new URL(imgUrl.trim());
            if (!["http:", "https:"].includes(imageUrl.protocol)) throw new Error("Unsupported image URL protocol");
        } catch (_error) {
            return res.status(400).send({ success: false, message: "Provide a valid HTTP or HTTPS image URL" });
        }

        let Brand = {
            BrandName: BrandName.trim(),
            Descriptin: typeof Descriptin === "string" ? Descriptin.trim() : "",
            imgUrl: imgUrl.trim()
        }

        let AddBrandQuery = await collection.insertOne(Brand)
        if (AddBrandQuery.acknowledged) {
            return res.status(200).send({ success: true, message: "Brand Added SuccesFully" })
        }
    } catch (error) {
        return res.status(500).send({ success: false, message: "Internal Server Error" })
    }


}

let FetchBrands = async (req, res) => {
    try {
        let db = await ConnectDb()
        let brand_collection = await db.collection("Brand")
        let brands = await brand_collection.find().toArray()
        return res.status(200).send({ success: "true", message: "Brands Fetched SuccesFully..!", brands })

    } catch (error) {
        return res.status(500).send({ success: "false", message: "Internal Server Error", brands })

    }

}

let DeleteBrands = async (req, res) => {
    try {
        let { BrandId } = req.params;
        if (!isValidObjectId(BrandId)) {
            return res.status(400).send({ success: false, message: "Invalid brand ID" });
        }

        let db = await ConnectDb()
        let brand_collection = await db.collection("Brand")
        let result = await brand_collection.deleteOne({ _id: new ObjectId(BrandId) });
        if (!result.deletedCount) {
            return res.status(404).send({ success: false, message: "Brand Not Found" });
        }
        return res.status(200).send({ success: true, message: "Brand Deleted SuccesFully..!" })
    } catch (error) {

        return res.status(500).send({ success: false, message: "Internal Server Error" })
    }


}

const updateBrand = async (req, res) => {
    try {
        let { _id } = req.params;
        let { BrandName, imgUrl } = req.body;

        if (!isValidObjectId(_id)) {
            return res.status(400).send({ success: false, message: "Invalid brand ID" });
        }
        let db = await ConnectDb();
        let collection = db.collection("Brand");
        if (typeof BrandName !== "string" || !BrandName.trim() ||
            typeof imgUrl !== "string" || !imgUrl.trim() ||
            BrandName.trim().length > 100) {
            return res.status(400).send({
                success: false,
                message: "Provide a brand name (maximum 100 characters) and image URL"
            });
        }
        try {
            const imageUrl = new URL(imgUrl.trim());
            if (!["http:", "https:"].includes(imageUrl.protocol)) throw new Error("Unsupported image URL protocol");
        } catch (_error) {
            return res.status(400).send({ success: false, message: "Provide a valid HTTP or HTTPS image URL" });
        }

        // Update Brand
        let UpdateBrandQuery = await collection.updateOne(
            {
                _id: new ObjectId(_id)
            },
            {
                $set: {
                    BrandName: BrandName.trim(),
                    imgUrl: imgUrl.trim()
                }
            }
        );

        // Check if brand exists
        if (UpdateBrandQuery.matchedCount === 0) {
            return res.status(404).send({
                success: false,
                message: "Brand Not Found"
            });
        }

        // Check if updated
        if (UpdateBrandQuery.modifiedCount > 0) {
            return res.status(200).send({
                success: true,
                message: "Brand Updated Successfully"
            });
        }

        return res.status(200).send({
            success: true,
            message: "No Changes Made"
        });

    } catch (error) {

        console.log("Update Brand Error =>", error);

        return res.status(500).send({
            success: false,
            message: "Internal Server Error"
        });
    }
};



module.exports = { addBrand, FetchBrands, DeleteBrands ,updateBrand }