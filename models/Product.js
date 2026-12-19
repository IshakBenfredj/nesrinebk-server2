const mongoose = require("mongoose");

const SizeSchema = new mongoose.Schema(
  {
    size: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    quantity: {
      type: Number,
      required: true,
      min: 0,
    },
    barcode: {
      type: String,
      required: true,
      unique: true,
      maxlength: 6,
    },
  },
  { _id: false },
);

const ColorVariantSchema = new mongoose.Schema(
  {
    color: {
      type: String,
      required: true,
      match: [/^#([A-Fa-f0-9]{6})$/, "Hex color code"],
    },
    images: {
      type: [String],
      default: [],
    },
    sizes: {
      type: [SizeSchema],
    },
  },
  { _id: false },
);

const ProductSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
    },
    originalPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    price: {
      type: Number,
      required: true,
      min: 0,
    },
    fabric: {
      type: String,
      default: "غير محدد",
    },
    colors: {
      type: [ColorVariantSchema],
      required: true,
    },
    category: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: "Category",
      required: true,
    },
    soldCount: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

ProductSchema.pre("validate", function (next) {
  if (this.colors && Array.isArray(this.colors)) {
    const seen = new Set();
    for (const color of this.colors) {
      if (color.sizes && Array.isArray(color.sizes)) {
        for (const size of color.sizes) {
          if (size.barcode) {
            const b = String(size.barcode).trim();
            if (seen.has(b)) {
              return next(
                new Error(`تكرار في الباركود (${b}) داخل نفس المنتج غير مسموح به`)
              );
            }
            seen.add(b);
          }
        }
      }
    }
  }
  next();
});

ProductSchema.index({ name: "text", description: "text" });
ProductSchema.index({ "colors.color": 1 });
ProductSchema.index({ category: 1 });
ProductSchema.index({ price: 1 });
ProductSchema.index({ createdAt: -1 });

ProductSchema.virtual("totalStock").get(function () {
  if (!this.colors || !Array.isArray(this.colors)) return 0;
  return this.colors.reduce((sum, color) => {
    const sizes = Array.isArray(color.sizes) ? color.sizes : [];
    const colorTotal = sizes.reduce(
      (sSum, size) => sSum + (Number(size.quantity) || 0),
      0
    );
    return sum + colorTotal;
  }, 0);
});

module.exports = mongoose.model("Product", ProductSchema);
