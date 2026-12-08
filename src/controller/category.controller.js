const { ObjectId } = require("mongodb")
const { ConnectDb } = require("../config/connectDb")

const isValidObjectId = (value) => typeof value === "string" && /^[a-f\d]{24}$/i.test(value);

const addCategory = async (req, res) => {
    try {
        let db = await ConnectDb()
        let collection = db.collection("Cateogry")
        let { CateogryName, imgUrl } = req.body
        if (!CateogryName || !imgUrl) {
            return res.status(400).send({ success: false, message: "All Fields Are Required" })

        }

        let Category = {
            CateogryName, imgUrl
        }

        let AddCategoryQuery = await collection.insertOne(Category)

        return res.status(200).send({ success: true, message: "Category Added SuccesFully", data: Category })

    } catch (error) {
        console.error("Failed to add category:", error.message);
        return res.status(500).send({ success: false, message: "Unable to add category" });
    }




}

let FetchCategory = async (req, res) => {
    try {
        let db = await ConnectDb()
        let Category_collection = await db.collection("Cateogry")
        let Category = await Category_collection.find().toArray()
        return res.status(200).send({ success: "true", message: " Cateogry Found SuccesFully..!", Category })


    } catch (error) {
        return res.status(500).send({ success: "false", message: "Internal  Server Error" })

    }

}

let DeleteCategory = async (req, res) => {
    try {
        let { _id } = req.params;
        if (!isValidObjectId(_id)) {
            return res.status(400).send({ success: false, message: "Invalid category ID" });
        }
        let db = await ConnectDb()
        let Category_collection = await db.collection("Cateogry")
        let Category = await Category_collection.deleteOne({ _id: new ObjectId(_id) })
        if (!Category.deletedCount) {
            return res.status(404).send({ success: false, message: "Category Not Found" });
        }
        return res.status(200).send({ success: true, message: " Cateogry Deleted SuccesFully..!", Category })


    } catch (error) {
        return res.status(500).send({ success: "false", message: "Internal  Server Error" })

    }

}

let Updatecategory = async (req, res) => {
    try {

        let { _id } = req.params;
        if (!isValidObjectId(_id)) {
            return res.status(400).send({ success: false, message: "Invalid category ID" });
        }

        let { CateogryName, imgUrl } = req.body;

        let db = await ConnectDb();

        let Category_collection = db.collection("Cateogry");

        let Category = await Category_collection.updateOne(
            {
                _id: ObjectId.createFromHexString(_id)
            },
            {
                $set: {
                    CateogryName: CateogryName,
                    imgUrl: imgUrl
                }
            }
        );

        if (!Category.matchedCount) {
            return res.status(404).send({ success: false, message: "Category Not Found" });
        }
        return res.status(200).send({
            success: true,
            message: "Category Updated Successfully..!",
            Category
        });

    } catch (error) {

        console.log(error);

        return res.status(500).send({
            success: false,
            message: "Internal Server Error"
        });

    }
};
module.exports = { addCategory, FetchCategory, DeleteCategory, Updatecategory }