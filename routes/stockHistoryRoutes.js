const express = require("express");
const router = express.Router();
const StockHistory = require("../models/StockHistory");
const { protect, authorizeRoles } = require("../middleware/authMiddleware");

router.get(
  "/",
  protect,
  authorizeRoles("admin", "inventory_manager"),
  async (req, res) => {
    try {
      const history = await StockHistory.find()
        .populate("worker", "name")
        .sort({ createdAt: -1 })
        .lean();
      res.json({ success: true, data: history });
    } catch (error) {
      console.error("Error fetching stock history:", error);
      res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء جلب سجل تغييرات الكميات",
      });
    }
  }
);

module.exports = router;
