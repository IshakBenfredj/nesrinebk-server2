// routes/productHistory.js
const express = require("express");
const router = express.Router();
const ProductHistory = require("../models/ProductHistory");
const { protect, authorizeRoles } = require("../middleware/authMiddleware");

// GET all product history records (admin & inventory_manager)
router.get(
  "/",
  protect,
  authorizeRoles("admin", "inventory_manager"),
  async (req, res) => {
    try {
      const history = await ProductHistory.find()
        .sort({ createdAt: -1 })
        .populate("worker", "name")
        .lean();
      res.json({ success: true, data: history });
    } catch (error) {
      console.error("Error fetching product history:", error);
      res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب سجل تعديلات المنتجات",
      });
    }
  }
);

module.exports = router;
