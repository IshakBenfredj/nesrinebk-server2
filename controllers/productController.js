const mongoose = require("mongoose");
const Product = require("../models/Product");
const Category = require("../models/Category");
const Order = require("../models/Order");
const Sale = require("../models/Sale");
const StockHistory = require("../models/StockHistory");
const ProductHistory = require("../models/ProductHistory");

const { generateBarcode, generateUniqueBarcode } = require("../utils/barcodeGenerator");
const { uploadMultipleImages, deleteFileByUrl } = require("../utils/r2Storage");

exports.createProduct = async (req, res) => {
  try {
    const {
      name,
      fabric,
      description,
      price,
      category,
      colors,
      originalPrice,
    } = req.body;

    const userId = req.user?._id;
    if (req.user.role === "worker") {
      return res.status(403).json({
        success: false,
        message: "غير مصرح للعاملات بإنشاء المنتجات",
      });
    }

    if (
      !name ||
      !price ||
      !originalPrice ||
      !category ||
      !colors ||
      colors.length === 0
    ) {
      return res.status(400).json({
        success: false,
        message: "الحقول المطلوبة مفقودة: الاسم، السعر، التصنيف، الألوان",
        data: null,
      });
    }

    const invalidColors = colors.some(
      (color) => !color.sizes || color.sizes.length === 0,
    );
    if (invalidColors) {
      return res.status(400).json({
        success: false,
        message: "يجب أن يحتوي كل لون على مقاس واحد على الأقل",
        data: null,
      });
    }

    // Process colors, assign valid images and strictly unique barcodes
    const seenBarcodesInCreation = new Set();
    const processedColors = await Promise.all(
      colors.map(async (color) => {
        const validImages = Array.isArray(color.images)
          ? color.images.filter(
              (img) => typeof img === "string" && img.startsWith("http"),
            )
          : [];
        const processedSizes = await Promise.all(
          (color.sizes || []).map(async (size) => {
            let barcode = size.barcode ? String(size.barcode).trim() : null;

            // If barcode is missing, already seen in this product payload, or exists elsewhere in DB
            if (!barcode || seenBarcodesInCreation.has(barcode)) {
              barcode = await generateUniqueBarcode();
            } else {
              const existing = await Product.findOne({
                "colors.sizes.barcode": barcode,
              })
                .select("_id")
                .lean();
              if (existing) {
                barcode = await generateUniqueBarcode();
              }
            }
            seenBarcodesInCreation.add(barcode);

            return {
              ...size,
              size: String(size.size).trim().toUpperCase(),
              quantity:
                typeof size.quantity === "number"
                  ? size.quantity
                  : Number(size.quantity) || 0,
              barcode,
            };
          }),
        );
        return {
          ...color,
          images: validImages,
          sizes: processedSizes,
        };
      }),
    );

    const product = new Product({
      name,
      description,
      price,
      category,
      fabric,
      originalPrice,
      colors: processedColors,
    });

    await product.save();
    await product.populate("category", "name");

    // 📜 Log initial stock quantities
    const historyDocs = [];
    processedColors.forEach((color) => {
      color.sizes.forEach((size) => {
        historyDocs.push({
          productId: product._id,
          productName: product.name,
          color: color.color,
          size: size.size,
          changeAmount: size.quantity, // first time added
          newQuantity: size.quantity, // same as initial
          worker: userId,
        });
      });
    });
    await StockHistory.insertMany(historyDocs);

    res.status(201).json({
      success: true,
      message: "تم إنشاء المنتج بنجاح",
      data: product,
    });
  } catch (error) {
    console.error("Error creating product:", error);
    res.status(500).json({
      success: false,
      message: "حدث خطأ أثناء إنشاء المنتج",
      data: null,
    });
  }
};

exports.getProducts = async (req, res) => {
  try {
    const {
      category,
      color,
      search,
      barcode,
      minPrice,
      maxPrice,
      sortBy,
      page,
      limit,
    } = req.query;
    const query = {};

    if (category) {
      if (mongoose.Types.ObjectId.isValid(category)) {
        query.category = { $in: [category] };
      } else {
        const catDoc = await Category.findOne({ name: category });
        if (catDoc) {
          query.category = { $in: [catDoc._id] };
        }
      }
    }

    if (color) query["colors.color"] = color;

    if (barcode && barcode.trim()) {
      const cleanBarcode = barcode.trim().replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&");
      query["colors.sizes.barcode"] = { $regex: cleanBarcode, $options: "i" };
    } else if (search && search.trim()) {
      const trimmed = search.trim().replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&");
      query.$or = [
        { name: { $regex: trimmed, $options: "i" } },
        { "colors.sizes.barcode": { $regex: trimmed, $options: "i" } },
        { fabric: { $regex: trimmed, $options: "i" } },
      ];
    }

    if (minPrice || maxPrice) {
      query.price = {};
      if (minPrice) query.price.$gte = parseFloat(minPrice);
      if (maxPrice) query.price.$lte = parseFloat(maxPrice);
    }

    const isWorker = req.user && req.user.role === "worker";

    // Sorting
    let sort = { createdAt: -1 };
    if (sortBy === "nameAsc") sort = { name: 1 };
    else if (sortBy === "nameDesc") sort = { name: -1 };
    else if (sortBy === "priceAsc") sort = { price: 1 };
    else if (sortBy === "priceDesc") sort = { price: -1 };
    else if (sortBy === "newest") sort = { createdAt: -1 };
    else if (sortBy === "oldest") sort = { createdAt: 1 };

    let productsQuery = Product.find(query)
      .populate("category", "name")
      .select(isWorker ? "-originalPrice" : "")
      .sort(sort)
      .lean();

    const total = await Product.countDocuments(query);
    let pagination = null;

    if (page && limit) {
      const pageNum = parseInt(page, 10) || 1;
      const limitNum = parseInt(limit, 10) || 20;
      const skip = (pageNum - 1) * limitNum;
      productsQuery = productsQuery.skip(skip).limit(limitNum);
      pagination = {
        total,
        page: pageNum,
        limit: limitNum,
        pages: Math.ceil(total / limitNum) || 1,
      };
    }

    const products = await productsQuery;

    res.json({
      success: true,
      data: products,
      total,
      ...(pagination
        ? { pages: pagination.pages, currentPage: pagination.page }
        : { pages: 1, currentPage: 1 }),
    });
  } catch (error) {
    console.error("Error fetching products:", error);
    res.status(500).json({
      success: false,
      message: "حدث خطأ أثناء جلب المنتجات",
      data: null,
    });
  }
};

exports.getProductById = async (req, res) => {
  try {
    const product = await Product.findById(req.params.id)
      .populate(
        // Updated: Populate categories (plural)
        "category",
        "name",
      )
      .select(req.user.role === "worker" ? "-originalPrice" : "");
    if (!product) {
      return res.status(404).json({
        success: false,
        message: "المنتج غير موجود",
        data: null,
      });
    }
    res.json({
      success: true,
      data: product,
    });
  } catch (error) {
    console.error("Error fetching product:", error);
    res.status(500).json({
      success: false,
      message: "حدث خطأ أثناء جلب المنتج",
      data: null,
    });
  }
};
function isCloudinaryUrl(url) {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "res.cloudinary.com" ||
      parsed.hostname.endsWith(".cloudinary.com")
    );
  } catch {
    return false;
  }
}
// exports.updateProduct = async (req, res) => {
//   try {
//     const { id } = req.params;
//     const { name, price, category, colors, fabric, originalPrice } = req.body;
//     const userId = req.user?._id;

//     if (
//       !name ||
//       !price ||
//       !originalPrice ||
//       !category ||
//       !Array.isArray(category) ||
//       category.length === 0 ||
//       !colors ||
//       colors.length === 0
//     ) {
//       return res.status(400).json({
//         success: false,
//         message: "الحقول المطلوبة مفقودة: الاسم، السعر، التصنيف، الألوان",
//         data: null,
//       });
//     }

//     const product = await Product.findById(id);
//     if (!product) {
//       return res
//         .status(404)
//         .json({ success: false, message: "المنتج غير موجود" });
//     }

//     const oldColors = JSON.parse(JSON.stringify(product.colors));

//     const processedColors = await Promise.all(
//       colors.map(async (color) => {
//         const existingColor = product.colors.find(
//           (c) => c.color === color.color,
//         );

//         const base64Images = (color.images || []).filter((img) =>
//           img.startsWith("data:"),
//         );
//         const retainedImages = (color.images || []).filter(
//           (img) => !img.startsWith("data:"),
//         );

//         const newUploadedImages =
//           base64Images.length > 0
//             ? await uploadMultipleImages(base64Images)
//             : [];

//         const previousImages = existingColor?.images || [];
//         const removedImages = previousImages.filter(
//           (img) => !retainedImages.includes(img) && !isCloudinaryUrl(img),
//         );
//         await Promise.all(removedImages.map((img) => deleteFileByUrl(img)));

//         return {
//           ...color,
//           images: [...retainedImages, ...newUploadedImages],
//           sizes: color.sizes.map((size) => {
//             const existingSize = existingColor?.sizes?.find(
//               (s) => s.size === size.size,
//             );
//             return {
//               ...size,
//               barcode: existingSize?.barcode || generateBarcode(),
//             };
//           }),
//         };
//       }),
//     );

//     product.name = name;
//     product.price = price;
//     product.category = category;
//     product.originalPrice = originalPrice;
//     product.colors = processedColors;

//     // ###########################################################
//     // 📜 Comprehensive History Logging
//     const historyDocs = [];

//     // 1. Detect top-level changes
//     const oldName = product.name;
//     const oldPrice = product.price;
//     const oldOriginalPrice = product.originalPrice;
//     const oldFabric = product.fabric;
//     const oldCategory = product.category;

//     if (name !== oldName) {
//       historyDocs.push({
//         productId: product._id,
//         productName: name,
//         action: "product_updated",
//         details: { field: "name", old: oldName, new: name },
//         worker: userId,
//       });
//     }
//     if (price !== oldPrice) {
//       historyDocs.push({
//         productId: product._id,
//         productName: name,
//         action: "product_updated",
//         details: { field: "price", old: oldPrice, new: price },
//         worker: userId,
//       });
//     }
//     if (originalPrice !== oldOriginalPrice) {
//       historyDocs.push({
//         productId: product._id,
//         productName: name,
//         action: "product_updated",
//         details: {
//           field: "originalPrice",
//           old: oldOriginalPrice,
//           new: originalPrice,
//         },
//         worker: userId,
//       });
//     }
//     if (fabric && fabric !== oldFabric) {
//       historyDocs.push({
//         productId: product._id,
//         productName: name,
//         action: "product_updated",
//         details: { field: "fabric", old: oldFabric, new: fabric },
//         worker: userId,
//       });
//     }
//     // Category changes can be compared if needed (arrays)

//     // 2. Color & Size level changes
//     const oldColorsMap = new Map(oldColors.map((c) => [c.color, c]));

//     processedColors.forEach((newColor) => {
//       const oldColor = oldColorsMap.get(newColor.color);

//       if (!oldColor) {
//         // New color added
//         historyDocs.push({
//           productId: product._id,
//           productName: name,
//           action: "color_added",
//           details: {
//             color: newColor.color,
//             sizesCount: newColor.sizes.length,
//             imagesCount: newColor.images.length,
//           },
//           color: newColor.color,
//           worker: userId,
//         });
//       } else {
//         // Color exists → check sizes & images

//         const oldSizesMap = new Map(oldColor.sizes.map((s) => [s.size, s]));

//         newColor.sizes.forEach((newSize) => {
//           const oldSize = oldSizesMap.get(newSize.size);

//           if (!oldSize) {
//             // New size added
//             historyDocs.push({
//               productId: product._id,
//               productName: name,
//               action: "size_added",
//               details: {
//                 color: newColor.color,
//                 size: newSize.size,
//                 quantity: newSize.quantity,
//                 barcode: newSize.barcode,
//               },
//               color: newColor.color,
//               size: newSize.size,
//               worker: userId,
//             });
//           } else if (oldSize.quantity !== newSize.quantity) {
//             // Quantity changed (keep your existing stock logic too)
//             const changeAmount = newSize.quantity - oldSize.quantity;
//             historyDocs.push({
//               productId: product._id,
//               productName: name,
//               action: "stock_changed",
//               details: {
//                 color: newColor.color,
//                 size: newSize.size,
//                 oldQuantity: oldSize.quantity,
//                 newQuantity: newSize.quantity,
//                 changeAmount,
//               },
//               color: newColor.color,
//               size: newSize.size,
//               worker: userId,
//             });
//           }
//         });

//         // Detect removed sizes
//         oldColor.sizes.forEach((oldSize) => {
//           if (!newColor.sizes.some((ns) => ns.size === oldSize.size)) {
//             historyDocs.push({
//               productId: product._id,
//               productName: name,
//               action: "size_removed",
//               details: {
//                 color: newColor.color,
//                 size: oldSize.size,
//                 oldQuantity: oldSize.quantity,
//               },
//               color: newColor.color,
//               size: oldSize.size,
//               worker: userId,
//             });
//           }
//         });

//         // Image changes
//         const oldImages = oldColor.images || [];
//         const newImages = newColor.images || [];

//         const addedImages = newImages.filter((img) => !oldImages.includes(img));
//         const removedImages = oldImages.filter(
//           (img) => !newImages.includes(img),
//         );

//         addedImages.forEach((url) => {
//           historyDocs.push({
//             productId: product._id,
//             productName: name,
//             action: "image_added",
//             details: { color: newColor.color, imageUrl: url },
//             color: newColor.color,
//             worker: userId,
//           });
//         });

//         removedImages.forEach((url) => {
//           historyDocs.push({
//             productId: product._id,
//             productName: name,
//             action: "image_removed",
//             details: { color: newColor.color, imageUrl: url },
//             color: newColor.color,
//             worker: userId,
//           });
//         });
//       }
//     });

//     // Detect completely removed colors
//     oldColors.forEach((oldColor) => {
//       if (!processedColors.some((nc) => nc.color === oldColor.color)) {
//         historyDocs.push({
//           productId: product._id,
//           productName: name,
//           action: "color_removed",
//           details: {
//             color: oldColor.color,
//             sizesCount: oldColor.sizes.length,
//             imagesCount: oldColor.images.length,
//           },
//           color: oldColor.color,
//           worker: userId,
//         });
//       }
//     });

//     if (historyDocs.length > 0) {
//       await ProductHistory.insertMany(historyDocs);
//     }

//     // ###########################################################
//     if (fabric) product.fabric = fabric;

//     // 📜 Logging changes
//     const historyDocs = [];
//     processedColors.forEach((color) => {
//       color.sizes.forEach((size) => {
//         const oldQty =
//           oldColors
//             .find((c) => c.color === color.color)
//             ?.sizes.find((s) => s.size === size.size)?.quantity || 0;

//         const changeAmount = size.quantity - oldQty;
//         if (changeAmount !== 0) {
//           historyDocs.push({
//             productId: product._id,
//             productName: product.name,
//             color: color.color,
//             size: size.size,
//             changeAmount,
//             newQuantity: size.quantity,
//             worker: userId,
//           });
//         }
//       });
//     });
//     if (historyDocs.length) await StockHistory.insertMany(historyDocs);

//     await product.save();
//     await product.populate("category");

//     res.json({
//       success: true,
//       message: "تم تحديث المنتج بنجاح",
//       data: product,
//     });
//   } catch (error) {
//     console.error("Error updating product:", error);
//     res.status(500).json({
//       success: false,
//       message: "حدث خطأ أثناء تحديث المنتج",
//       data: null,
//     });
//   }
// };

// exports.deleteProduct = async (req, res) => {
//   try {
//     const product = await Product.findById(req.params.id);
//     if (!product) {
//       return res.status(404).json({
//         success: false,
//         message: "المنتج غير موجود",
//         data: null,
//       });
//     }

//     // Delete all images from R2
//     const imageUrls = product.colors.flatMap((color) => color.images || []);
//     await Promise.all(imageUrls.map((url) => deleteFileByUrl(url)));

//     await product.deleteOne();

//     res.json({
//       success: true,
//       message: "تم حذف المنتج بنجاح",
//       data: null,
//     });
//   } catch (error) {
//     console.error("Error deleting product:", error);
//     res.status(500).json({
//       success: false,
//       message: "حدث خطأ أثناء حذف المنتج",
//       data: null,
//     });
//   }
// };

// exports.updateSizeQuantity = async (req, res) => {
//   try {
//     const { productId, colorIndex, sizeIndex } = req.params;
//     const { quantity } = req.body;

//     if (typeof quantity !== "number" || quantity < 0) {
//       return res.status(400).json({
//         success: false,
//         message: "الكمية يجب أن تكون رقم موجب",
//         data: null,
//       });
//     }

//     const product = await Product.findById(productId);
//     if (!product) {
//       return res.status(404).json({
//         success: false,
//         message: "المنتج غير موجود",
//         data: null,
//       });
//     }

//     const colorIdx = parseInt(colorIndex);
//     if (colorIdx < 0 || colorIdx >= product.colors.length) {
//       return res.status(400).json({
//         success: false,
//         message: "اللون المحدد غير موجود",
//         data: null,
//       });
//     }

//     const szIdx = parseInt(sizeIndex);
//     if (szIdx < 0 || szIdx >= product.colors[colorIdx].sizes.length) {
//       return res.status(400).json({
//         success: false,
//         message: "المقاس المحدد غير موجود",
//         data: null,
//       });
//     }

//     product.colors[colorIdx].sizes[szIdx].quantity = quantity;

//     await product.save();

//     const changeAmount = quantity - oldQuantity;
//     if (changeAmount !== 0) {
//       await StockHistory.create({
//         productId: product._id,
//         productName: product.name,
//         color: product.colors[colorIdx].color,
//         size: sizeObj.size,
//         changeAmount,
//         newQuantity: quantity,
//         worker: userId,
//       });
//     }

//     res.json({
//       success: true,
//       message: "تم تحديث الكمية بنجاح",
//       data: {
//         productId,
//         colorIndex,
//         sizeIndex,
//         newQuantity: quantity,
//       },
//     });
//   } catch (error) {
//     console.error("Error updating size quantity:", error);
//     res.status(500).json({
//       success: false,
//       message: "حدث خطأ أثناء تحديث الكمية",
//       data: null,
//     });
//   }
// };

exports.updateProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, price, category, colors, fabric, originalPrice } = req.body;
    const userId = req.user?._id;

    if (req.user.role === "worker") {
      return res.status(403).json({
        success: false,
        message: "غير مصرح للعاملات بتعديل المنتجات",
      });
    }

    // Basic validation
    if (
      !name ||
      !price ||
      !originalPrice ||
      !category ||
      !Array.isArray(category) ||
      category.length === 0 ||
      !colors ||
      !Array.isArray(colors) ||
      colors.length === 0
    ) {
      return res.status(400).json({
        success: false,
        message: "الحقول المطلوبة مفقودة: الاسم، السعر، التصنيف، الألوان",
        data: null,
      });
    }

    const product = await Product.findById(id);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "المنتج غير موجود" });
    }

    // ==================== TAKE OLD SNAPSHOT ====================
    const oldData = {
      name: product.name,
      price: Number(product.price),
      originalPrice: Number(product.originalPrice),
      fabric: product.fabric,
      colors: JSON.parse(JSON.stringify(product.colors)), // deep clone
    };

    console.log("Old Name:", oldData.name);
    console.log("New Name from body:", name);

    // ==================== PROCESS COLORS & IMAGES ====================
    const seenBarcodesInUpdate = new Set();
    const processedColors = await Promise.all(
      colors.map(async (color) => {
        const existingColor = product.colors.find(
          (c) => (c.color || "").toLowerCase() === (color.color || "").toLowerCase(),
        );

        const validImages = Array.isArray(color.images)
          ? color.images.filter(
              (img) => typeof img === "string" && img.startsWith("http"),
            )
          : [];

        const processedSizes = await Promise.all(
          (color.sizes || []).map(async (size) => {
            let barcode = size.barcode ? String(size.barcode).trim() : null;

            // Search ONLY in existingColor for the exact same size to keep its original barcode
            if (!barcode && existingColor) {
              const existingSize = existingColor.sizes?.find(
                (s) =>
                  s.size.trim().toLowerCase() ===
                  String(size.size).trim().toLowerCase(),
              );
              if (existingSize?.barcode) {
                barcode = existingSize.barcode;
              }
            }

            // Ensure barcode is strictly unique and not duplicated within this product or across the database
            if (!barcode || seenBarcodesInUpdate.has(barcode)) {
              barcode = await generateUniqueBarcode();
            } else {
              // Check if barcode belongs to another product
              const conflict = await Product.findOne({
                _id: { $ne: product._id },
                "colors.sizes.barcode": barcode,
              })
                .select("_id")
                .lean();
              if (conflict) {
                barcode = await generateUniqueBarcode();
              }
            }
            seenBarcodesInUpdate.add(barcode);

            return {
              ...size,
              size: String(size.size).trim().toUpperCase(),
              quantity:
                typeof size.quantity === "number"
                  ? size.quantity
                  : Number(size.quantity) || 0,
              barcode,
            };
          }),
        );

        return {
          ...color,
          images: validImages,
          sizes: processedSizes,
        };
      }),
    );

    // Delete removed images from R2
    const oldAllImages = oldData.colors.flatMap((c) => c.images || []);
    const newAllImages = processedColors.flatMap((c) => c.images || []);
    const removedImages = oldAllImages.filter(
      (img) => !newAllImages.includes(img) && !isCloudinaryUrl(img),
    );
    if (removedImages.length > 0) {
      await Promise.all(removedImages.map((img) => deleteFileByUrl(img)));
    }

    // ==================== APPLY CHANGES ====================
    product.name = name;
    product.price = price;
    product.originalPrice = originalPrice;
    product.category = category;
    product.colors = processedColors;
    if (fabric !== undefined) product.fabric = fabric;

    // ==================== BUILD HISTORY DOCS ====================
    const historyDocs = [];

    // Top-level changes
    if (name !== oldData.name) {
      historyDocs.push({
        productId: product._id,
        productName: name,
        action: "product_updated",
        details: { field: "name", old: oldData.name, new: name },
        worker: userId,
      });
    }

    if (Number(price) !== oldData.price) {
      historyDocs.push({
        productId: product._id,
        productName: name,
        action: "product_updated",
        details: { field: "price", old: oldData.price, new: price },
        worker: userId,
      });
    }

    if (Number(originalPrice) !== oldData.originalPrice) {
      historyDocs.push({
        productId: product._id,
        productName: name,
        action: "product_updated",
        details: {
          field: "originalPrice",
          old: oldData.originalPrice,
          new: originalPrice,
        },
        worker: userId,
      });
    }

    if (fabric !== undefined && fabric !== oldData.fabric) {
      historyDocs.push({
        productId: product._id,
        productName: name,
        action: "product_updated",
        details: { field: "fabric", old: oldData.fabric, new: fabric },
        worker: userId,
      });
    }

    // Color / Size / Image changes
    const oldColorsMap = new Map(
      oldData.colors.map((c) => [(c.color || "").toLowerCase(), c]),
    );

    processedColors.forEach((newColor) => {
      const oldColor = oldColorsMap.get((newColor.color || "").toLowerCase());

      if (!oldColor) {
        // New color added
        historyDocs.push({
          productId: product._id,
          productName: name,
          action: "color_added",
          details: {
            color: newColor.color,
            sizesCount: newColor.sizes.length,
            imagesCount: newColor.images.length,
          },
          color: newColor.color,
          worker: userId,
        });
      } else {
        const oldSizesByBarcode = new Map(
          oldColor.sizes.map((s) => [s.barcode, s]),
        );
        const oldSizesByName = new Map(
          oldColor.sizes.map((s) => [s.size.trim().toUpperCase(), s]),
        );

        // New or changed sizes
        newColor.sizes.forEach((newSize) => {
          const oldSize =
            (newSize.barcode ? oldSizesByBarcode.get(newSize.barcode) : null) ||
            oldSizesByName.get(newSize.size.trim().toUpperCase());

          if (!oldSize) {
            historyDocs.push({
              productId: product._id,
              productName: name,
              action: "size_added",
              details: {
                color: newColor.color,
                size: newSize.size,
                quantity: newSize.quantity,
                barcode: newSize.barcode,
              },
              color: newColor.color,
              size: newSize.size,
              worker: userId,
            });
          } else {
            // Check if size was renamed
            if (oldSize.size !== newSize.size) {
              historyDocs.push({
                productId: product._id,
                productName: name,
                action: "size_updated",
                details: {
                  color: newColor.color,
                  oldSize: oldSize.size,
                  newSize: newSize.size,
                  barcode: newSize.barcode,
                },
                color: newColor.color,
                size: newSize.size,
                worker: userId,
              });
            }

            // Check if stock quantity changed
            if (oldSize.quantity !== newSize.quantity) {
              const changeAmount = newSize.quantity - oldSize.quantity;
              historyDocs.push({
                productId: product._id,
                productName: name,
                action: "stock_changed",
                details: {
                  color: newColor.color,
                  size: newSize.size,
                  oldQuantity: oldSize.quantity,
                  newQuantity: newSize.quantity,
                  changeAmount,
                  barcode: newSize.barcode,
                },
                color: newColor.color,
                size: newSize.size,
                worker: userId,
              });
            }
          }
        });

        // Removed sizes
        oldColor.sizes.forEach((oldSize) => {
          const stillExists = newColor.sizes.some(
            (ns) =>
              (ns.barcode && ns.barcode === oldSize.barcode) ||
              ns.size.trim().toUpperCase() === oldSize.size.trim().toUpperCase(),
          );
          if (!stillExists) {
            historyDocs.push({
              productId: product._id,
              productName: name,
              action: "size_removed",
              details: {
                color: newColor.color,
                size: oldSize.size,
                oldQuantity: oldSize.quantity,
                barcode: oldSize.barcode,
              },
              color: newColor.color,
              size: oldSize.size,
              worker: userId,
            });
          }
        });

        // Images
        const oldImages = oldColor.images || [];
        const newImages = newColor.images || [];

        const addedImages = newImages.filter((img) => !oldImages.includes(img));
        const removedImages = oldImages.filter(
          (img) => !newImages.includes(img),
        );

        addedImages.forEach((url) => {
          historyDocs.push({
            productId: product._id,
            productName: name,
            action: "image_added",
            details: { color: newColor.color, imageUrl: url },
            color: newColor.color,
            worker: userId,
          });
        });

        removedImages.forEach((url) => {
          historyDocs.push({
            productId: product._id,
            productName: name,
            action: "image_removed",
            details: { color: newColor.color, imageUrl: url },
            color: newColor.color,
            worker: userId,
          });
        });
      }
    });

    // Removed colors
    oldData.colors.forEach((oldColor) => {
      if (
        !processedColors.some(
          (nc) =>
            (nc.color || "").toLowerCase() === (oldColor.color || "").toLowerCase(),
        )
      ) {
        historyDocs.push({
          productId: product._id,
          productName: name,
          action: "color_removed",
          details: {
            color: oldColor.color,
            sizesCount: oldColor.sizes.length,
            imagesCount: oldColor.images?.length || 0,
          },
          color: oldColor.color,
          worker: userId,
        });
      }
    });

    // ==================== SAVE HISTORY ====================
    if (historyDocs.length > 0) {
      console.log(
        `✅ Logging ${historyDocs.length} history entries for product ${product._id}`,
      );
      await ProductHistory.insertMany(historyDocs);
    } else {
      console.log("⚠️ No changes detected - nothing to log");
    }

    // ==================== SAVE PRODUCT ====================
    await product.save();
    await product.populate("category");

    res.json({
      success: true,
      message: "تم تحديث المنتج بنجاح",
      data: product,
    });
  } catch (error) {
    console.error("Error updating product:", error);
    res.status(500).json({
      success: false,
      message: "حدث خطأ أثناء تحديث المنتج",
      data: null,
    });
  }
};

exports.deleteProduct = async (req, res) => {
  try {
    if (req.user.role === "worker") {
      return res.status(403).json({
        success: false,
        message: "غير مصرح للعاملات بحذف المنتجات",
      });
    }
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "المنتج غير موجود" });
    }

    const userId = req.user?._id;

    // Log deletion before deleting images/product
    await ProductHistory.create({
      productId: product._id,
      productName: product.name,
      action: "product_deleted",
      details: {
        colorsCount: product.colors.length,
        totalStock: product.colors.reduce(
          (sum, c) => sum + c.sizes.reduce((s, size) => s + size.quantity, 0),
          0,
        ),
      },
      worker: userId,
    });

    // Delete images
    const imageUrls = product.colors.flatMap((color) => color.images || []);
    await Promise.all(imageUrls.map((url) => deleteFileByUrl(url)));

    await product.deleteOne();

    res.json({
      success: true,
      message: "تم حذف المنتج بنجاح",
      data: null,
    });
  } catch (error) {
    console.error("Error deleting product:", error);
    res
      .status(500)
      .json({ success: false, message: "حدث خطأ أثناء حذف المنتج" });
  }
};

exports.updateSizeQuantity = async (req, res) => {
  try {
    const { productId, colorIndex, sizeIndex } = req.params;
    const { quantity } = req.body;
    const userId = req.user?._id; // worker ID from auth middleware

    if (typeof quantity !== "number" || quantity < 0) {
      return res
        .status(400)
        .json({ success: false, message: "الكمية يجب أن تكون رقم موجب" });
    }

    const product = await Product.findById(productId);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "المنتج غير موجود" });
    }

    const colorIdx = parseInt(colorIndex);
    const szIdx = parseInt(sizeIndex);

    const sizeObj = product.colors[colorIdx].sizes[szIdx];
    const oldQuantity = sizeObj.quantity;
    console.log(
      `Updating stock for product ${productId}, color ${colorIdx}, size ${sizeIndex}: ${oldQuantity} -> ${quantity}`,
    );
    sizeObj.quantity = quantity;

    await product.save();

    const changeAmount = quantity - oldQuantity;
    if (changeAmount !== 0) {
      await StockHistory.create({
        productId: product._id,
        productName: product.name,
        color: product.colors[colorIdx].color,
        size: sizeObj.size,
        changeAmount,
        newQuantity: quantity,
        worker: userId,
      });
    }

    res.json({
      success: true,
      message: "تم تحديث الكمية بنجاح",
      data: { productId, colorIndex, sizeIndex, newQuantity: quantity },
    });
  } catch (error) {
    console.error("Error updating size quantity:", error);
    res
      .status(500)
      .json({ success: false, message: "حدث خطأ أثناء تحديث الكمية" });
  }
};

// GET /api/products/by-barcode/:barcode
exports.getProductByBarcode = async (req, res) => {
  try {
    const { barcode } = req.params;
    if (!barcode) {
      return res
        .status(400)
        .json({ success: false, message: "الباركود مطلوب" });
    }

    const trimmedBarcode = String(barcode).trim();

    // Find product containing this size barcode
    const product = await Product.findOne(
      { "colors.sizes.barcode": trimmedBarcode },
      { name: 1, price: 1, originalPrice: 1, fabric: 1, colors: 1 }
    ).lean();

    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "المنتج غير موجود" });
    }

    // Locate matching color and size
    let foundColor = null;
    let foundSize = null;

    for (const color of product.colors) {
      for (const size of color.sizes) {
        if (String(size.barcode).trim() === trimmedBarcode) {
          foundColor = color;
          foundSize = size;
          break;
        }
      }
      if (foundSize) break;
    }

    if (!foundSize || !foundColor) {
      return res
        .status(404)
        .json({ success: false, message: "لم يتم العثور على المقاس المطلوب" });
    }

    // Check reserved quantity in unconfirmed orders only
    const reservedOrders = await Order.aggregate([
      {
        $match: {
          status: "غير مؤكدة",
          "items.barcode": trimmedBarcode,
        },
      },
      { $unwind: "$items" },
      { $match: { "items.barcode": trimmedBarcode } },
      {
        $group: {
          _id: "$items.barcode",
          reservedQty: { $sum: "$items.quantity" },
        },
      },
    ]);

    const reservedQty =
      reservedOrders.length > 0 ? reservedOrders[0].reservedQty : 0;
    const availableQty = foundSize.quantity - reservedQty;

    const isWorker = req.user && req.user.role === "worker";

    res.json({
      success: true,
      data: {
        product: product._id,
        barcode: foundSize.barcode,
        name: product.name,
        price: product.price,
        originalPrice: isWorker ? undefined : product.originalPrice,
        size: foundSize.size,
        color: foundColor.color,
        physicalQuantity: foundSize.quantity,
        reservedQty,
        availableQty,
      },
    });
  } catch (error) {
    console.error("Error fetching product by barcode:", error);
    res
      .status(500)
      .json({ success: false, message: "حدث خطأ أثناء فحص الباركود" });
  }
};

// Helper: reconstruct original items before any exchanges on a Sale or Order
function reconstructInitialItems(currentItems, exchanges) {
  const initial = (currentItems || []).map((it) => ({ ...it }));
  const sortedExchanges = [...(exchanges || [])].sort(
    (a, b) => new Date(a.exchangedAt || 0) - new Date(b.exchangedAt || 0)
  );

  for (let i = sortedExchanges.length - 1; i >= 0; i--) {
    const ex = sortedExchanges[i];
    if (!ex || !ex.originalItem) continue;
    const withBc = String(ex.exchangedWith?.barcode || "").trim();
    const idx = initial.findIndex(
      (it) => String(it.barcode || "").trim() === withBc
    );
    if (idx !== -1) {
      initial[idx] = { ...ex.originalItem };
    } else {
      initial.push({ ...ex.originalItem });
    }
  }

  return { initialItems: initial, sortedExchanges };
}

// GET /api/products/barcode-transactions/:barcode
exports.getBarcodeTransactions = async (req, res) => {
  try {
    const { barcode } = req.params;
    const { from, to, scope = "barcode" } = req.query;

    if (!barcode || !String(barcode).trim()) {
      return res
        .status(400)
        .json({ success: false, message: "يرجى إدخال الباركود" });
    }

    const trimmedBarcode = String(barcode).trim();
    const queryScope = scope === "product" ? "product" : "barcode";

    // Parse optional date range using Algeria local timezone (+01:00)
    let fromDate = null;
    let toDate = null;

    if (from && String(from).trim()) {
      const fromStr = String(from).trim();
      fromDate = /^\d{4}-\d{2}-\d{2}$/.test(fromStr)
        ? new Date(`${fromStr}T00:00:00.000+01:00`)
        : new Date(fromStr);
      if (isNaN(fromDate.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: "صيغة تاريخ البداية غير صالحة" });
      }
    }

    if (to && String(to).trim()) {
      const toStr = String(to).trim();
      toDate = /^\d{4}-\d{2}-\d{2}$/.test(toStr)
        ? new Date(`${toStr}T23:59:59.999+01:00`)
        : new Date(toStr);
      if (isNaN(toDate.getTime())) {
        return res
          .status(400)
          .json({ success: false, message: "صيغة تاريخ النهاية غير صالحة" });
      }
    }

    if (fromDate && toDate && fromDate > toDate) {
      return res.status(400).json({
        success: false,
        message: "تاريخ البداية لا يمكن أن يكون بعد تاريخ النهاية",
      });
    }

    const isWithinRange = (dateVal) => {
      if (!dateVal) return !fromDate && !toDate;
      const d = new Date(dateVal);
      if (isNaN(d.getTime())) return false;
      if (fromDate && d < fromDate) return false;
      if (toDate && d > toDate) return false;
      return true;
    };

    const normColor = (c) => String(c || "").trim().toLowerCase();
    const normSize = (s) => String(s || "").trim().toUpperCase();
    const normBc = (b) => String(b || "").trim();

    // 1. Find all products containing this barcode (also checks uniqueness)
    const matchedProducts = await Product.find({
      "colors.sizes.barcode": trimmedBarcode,
    })
      .populate("category", "name")
      .lean();

    if (!matchedProducts || matchedProducts.length === 0) {
      return res.status(404).json({
        success: false,
        message: `لم يتم العثور على أي منتج يحمل الباركود: ${trimmedBarcode}`,
      });
    }

    // Collect all occurrences of this barcode across the DB
    const duplicateOccurrences = [];
    for (const p of matchedProducts) {
      for (const c of p.colors || []) {
        for (const s of c.sizes || []) {
          if (normBc(s.barcode) === trimmedBarcode) {
            duplicateOccurrences.push({
              productId: String(p._id),
              productName: p.name,
              color: c.color,
              size: s.size,
              quantity: s.quantity,
              barcode: s.barcode,
            });
          }
        }
      }
    }

    const product = matchedProducts[0];
    const productIdStr = String(product._id);

    let matchedColor = null;
    let matchedSize = null;
    const allProductBarcodes = [];
    let totalProductStock = 0;

    for (const c of product.colors || []) {
      for (const s of c.sizes || []) {
        totalProductStock += Number(s.quantity) || 0;
        if (s.barcode) allProductBarcodes.push(normBc(s.barcode));
        if (!matchedSize && normBc(s.barcode) === trimmedBarcode) {
          matchedColor = c;
          matchedSize = s;
        }
      }
    }

    if (!matchedColor || !matchedSize) {
      return res.status(404).json({
        success: false,
        message: "تعذر تحديد اللون أو المقاس المرتبط بهذا الباركود",
      });
    }

    const targetColorNorm = normColor(matchedColor.color);
    const targetSizeNorm = normSize(matchedSize.size);
    const productBarcodeSet = new Set(allProductBarcodes);

    const matchesScopeItem = (item) => {
      if (!item) return false;
      const itemBc = normBc(item.barcode);
      const itemProdId = String(item.product || "");
      if (queryScope === "product") {
        return itemProdId === productIdStr || productBarcodeSet.has(itemBc);
      }
      if (itemBc === trimmedBarcode) return true;
      return (
        itemProdId === productIdStr &&
        normColor(item.color) === targetColorNorm &&
        normSize(item.size) === targetSizeNorm
      );
    };

    const matchesScopeHistory = (color, size, detailsBarcode) => {
      if (queryScope === "product") return true;
      if (detailsBarcode && normBc(detailsBarcode) === trimmedBarcode) {
        return true;
      }
      return (
        normColor(color) === targetColorNorm &&
        normSize(size) === targetSizeNorm
      );
    };

    // Build Mongo date filter for fast DB queries
    const dateCond = {};
    if (fromDate) dateCond.$gte = fromDate;
    if (toDate) dateCond.$lte = toDate;
    const hasDateFilter = Boolean(fromDate || toDate);

    // 2. Fetch all relevant collections in parallel
    const [
      stockHistories,
      productHistories,
      sales,
      orders,
      unconfirmedOrdersAll,
      pendingPrepaidSalesAll,
    ] = await Promise.all([
      StockHistory.find({
        productId: product._id,
        ...(hasDateFilter ? { createdAt: dateCond } : {}),
      })
        .populate("worker", "name")
        .sort({ createdAt: 1 })
        .lean(),

      ProductHistory.find({
        $or: [
          { productId: product._id },
          { "details.barcode": { $in: allProductBarcodes } },
        ],
        ...(hasDateFilter ? { createdAt: dateCond } : {}),
      })
        .populate("worker", "name")
        .sort({ createdAt: 1 })
        .lean(),

      Sale.find({
        $and: [
          {
            $or: [
              { "items.product": product._id },
              { "items.barcode": { $in: allProductBarcodes } },
              { "exchanges.originalItem.product": product._id },
              { "exchanges.originalItem.barcode": { $in: allProductBarcodes } },
              { "exchanges.exchangedWith.product": product._id },
              { "exchanges.exchangedWith.barcode": { $in: allProductBarcodes } },
            ],
          },
          ...(hasDateFilter
            ? [
                {
                  $or: [
                    { createdAt: dateCond },
                    { exchangedAt: dateCond },
                    { finalPaymentAt: dateCond },
                    { cancelledAt: dateCond },
                    { "exchanges.exchangedAt": dateCond },
                  ],
                },
              ]
            : []),
        ],
      })
        .populate("cashier", "name")
        .populate("exchangeCashier", "name")
        .populate("finalCashier", "name")
        .populate("cancelledBy", "name")
        .sort({ createdAt: 1 })
        .lean(),

      Order.find({
        $and: [
          {
            $or: [
              { "items.product": product._id },
              { "items.barcode": { $in: allProductBarcodes } },
              { "exchanges.originalItem.product": product._id },
              { "exchanges.originalItem.barcode": { $in: allProductBarcodes } },
              { "exchanges.exchangedWith.product": product._id },
              { "exchanges.exchangedWith.barcode": { $in: allProductBarcodes } },
            ],
          },
          ...(hasDateFilter
            ? [
                {
                  $or: [
                    { createdAt: dateCond },
                    { statusUpdatedAt: dateCond },
                    { exchangedAt: dateCond },
                    { "exchanges.exchangedAt": dateCond },
                  ],
                },
              ]
            : []),
        ],
      })
        .populate("createdBy", "name")
        .populate("exchangeCashier", "name")
        .sort({ createdAt: 1 })
        .lean(),

      // Always fetch ALL current unconfirmed orders for this product to compute exact reserved stock
      Order.find({
        status: "غير مؤكدة",
        $or: [
          { "items.product": product._id },
          { "items.barcode": { $in: allProductBarcodes } },
        ],
      })
        .populate("createdBy", "name")
        .sort({ createdAt: -1 })
        .lean(),

      // Always fetch ALL pending prepaid sales for this product (already deducted from stock!)
      Sale.find({
        isPrePaid: true,
        isCancelled: { $ne: true },
        $or: [{ finalPaymentAt: null }, { finalPaymentAt: { $exists: false } }],
        $and: [
          {
            $or: [
              { "items.product": product._id },
              { "items.barcode": { $in: allProductBarcodes } },
            ],
          },
        ],
      })
        .populate("cashier", "name")
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    // Build per-barcode reserved & pending-prepaid maps across all variants of this product
    const reservedByBarcode = new Map();
    const unconfirmedOrdersDiagnostic = [];
    for (const o of unconfirmedOrdersAll) {
      let matchedQtyInOrder = 0;
      const matchedOrderItems = [];
      for (const it of o.items || []) {
        const bc = normBc(it.barcode);
        if (productBarcodeSet.has(bc) || String(it.product) === productIdStr) {
          reservedByBarcode.set(bc, (reservedByBarcode.get(bc) || 0) + (Number(it.quantity) || 0));
        }
        if (matchesScopeItem(it)) {
          matchedQtyInOrder += Number(it.quantity) || 0;
          matchedOrderItems.push({
            barcode: it.barcode,
            color: it.color,
            size: it.size,
            quantity: it.quantity,
          });
        }
      }
      if (matchedQtyInOrder > 0) {
        unconfirmedOrdersDiagnostic.push({
          _id: String(o._id),
          orderNumber: o.orderNumber,
          fullName: o.fullName,
          phone: o.phone,
          state: o.state,
          source: o.source,
          createdAt: o.createdAt,
          createdBy: o.createdBy?.name || "غير معروف",
          quantity: matchedQtyInOrder,
          items: matchedOrderItems,
        });
      }
    }

    const pendingPrepaidByBarcode = new Map();
    const pendingPrepaidDiagnostic = [];
    for (const s of pendingPrepaidSalesAll) {
      const prepaid = Number(s.prepaidAmount) || 0;
      const total = Number(s.total) || 0;
      const discount = Number(s.discountAmount) || 0;
      const netTotal = Math.max(0, total - discount);
      if (prepaid >= netTotal) continue; // already fully paid at creation

      let matchedQtyInSale = 0;
      const matchedSaleItems = [];
      for (const it of s.items || []) {
        const bc = normBc(it.barcode);
        if (productBarcodeSet.has(bc) || String(it.product) === productIdStr) {
          pendingPrepaidByBarcode.set(
            bc,
            (pendingPrepaidByBarcode.get(bc) || 0) + (Number(it.quantity) || 0)
          );
        }
        if (matchesScopeItem(it)) {
          matchedQtyInSale += Number(it.quantity) || 0;
          matchedSaleItems.push({
            barcode: it.barcode,
            color: it.color,
            size: it.size,
            quantity: it.quantity,
          });
        }
      }
      if (matchedQtyInSale > 0) {
        pendingPrepaidDiagnostic.push({
          _id: String(s._id),
          barcode: s.barcode,
          createdAt: s.createdAt,
          cashier: s.cashier?.name || "غير معروف",
          total,
          discountAmount: discount,
          prepaidAmount: prepaid,
          remainingAmount: Math.max(0, netTotal - prepaid),
          quantity: matchedQtyInSale,
          items: matchedSaleItems,
        });
      }
    }

    // Build allVariants list for the product
    const allVariants = [];
    for (const c of product.colors || []) {
      const firstImage = Array.isArray(c.images) && c.images.length > 0 ? c.images[0] : null;
      for (const s of c.sizes || []) {
        const bc = normBc(s.barcode);
        const physicalQty = Number(s.quantity) || 0;
        const reservedQty = reservedByBarcode.get(bc) || 0;
        const pendingPrepaidQty = pendingPrepaidByBarcode.get(bc) || 0;
        allVariants.push({
          color: c.color,
          size: s.size,
          barcode: bc,
          physicalQuantity: physicalQty,
          reservedQuantity: reservedQty,
          availableQuantity: Math.max(0, physicalQty - reservedQty),
          pendingPrepaidQuantity: pendingPrepaidQty,
          image: firstImage,
          isSelected: bc === trimmedBarcode,
        });
      }
    }

    // 3. Build unified transaction timeline
    const transactions = [];
    const productCreatedDate = product.createdAt
      ? new Date(product.createdAt)
      : new mongoose.Types.ObjectId(product._id).getTimestamp();
    const productCreatedTime = productCreatedDate.getTime();

    // 3A. StockHistory entries (initial stock + quick quantity updates)
    for (const sh of stockHistories) {
      if (!isWithinRange(sh.createdAt)) continue;
      if (!matchesScopeHistory(sh.color, sh.size, null)) continue;

      const isInitialCreation =
        Math.abs(new Date(sh.createdAt).getTime() - productCreatedTime) < 5000;
      const changeAmount = Number(sh.changeAmount) || 0;
      const newQuantity = Number(sh.newQuantity) || 0;
      const oldQuantity = newQuantity - changeAmount;

      // Resolve current barcode for this color+size
      const variantMatch = allVariants.find(
        (v) =>
          normColor(v.color) === normColor(sh.color) &&
          normSize(v.size) === normSize(sh.size)
      );

      transactions.push({
        id: `sh-${sh._id}`,
        date: sh.createdAt,
        category: "stock",
        type: isInitialCreation ? "product_created" : "stock_manual",
        typeLabel: isInitialCreation
          ? "إنشاء المنتج (مخزون أولي)"
          : "تعديل مخزون يدوي",
        color: sh.color,
        size: sh.size,
        barcode: variantMatch?.barcode || trimmedBarcode,
        quantityChange: changeAmount,
        affectsStock: true,
        workerName: sh.worker?.name || "غير معروف",
        referenceCode: null,
        referenceId: null,
        link: null,
        details: isInitialCreation
          ? `إدخال أولي عند إنشاء المنتج (الكمية: ${newQuantity})`
          : `تعديل مباشر للكمية من ${oldQuantity} إلى ${newQuantity}`,
        meta: {
          oldQuantity,
          newQuantity,
        },
      });
    }

    // Fallback: if no initial creation record existed in StockHistory, emit creation date directly from Product.createdAt
    const hasInitialCreationRecord = transactions.some(
      (tx) => tx.type === "product_created"
    );
    if (!hasInitialCreationRecord && isWithinRange(productCreatedDate)) {
      const anyInitStockLog = stockHistories.find(
        (sh) =>
          Math.abs(new Date(sh.createdAt).getTime() - productCreatedTime) < 10000
      );

      transactions.push({
        id: `prod-created-${product._id}`,
        date: productCreatedDate,
        category: "stock",
        type: "product_created",
        typeLabel: "إنشاء المنتج",
        color: queryScope === "barcode" ? matchedColor.color : null,
        size: queryScope === "barcode" ? matchedSize.size : null,
        barcode: queryScope === "barcode" ? trimmedBarcode : null,
        quantityChange: 0,
        affectsStock: false,
        workerName: anyInitStockLog?.worker?.name || "غير مسجل",
        referenceCode: null,
        referenceId: null,
        link: null,
        details:
          "تاريخ إنشاء المنتج المسجل في قاعدة البيانات (لا يوجد سجل كمية أولية محفوظ لهذا المقاس في تاريخ المخزون)",
        meta: {
          fromProductCreatedAt: true,
        },
      });
    }

    // 3B. ProductHistory entries (edit product page modifications)
    const relevantActions = new Set([
      "stock_changed",
      "size_added",
      "size_removed",
      "size_updated",
      "color_added",
      "color_removed",
    ]);

    for (const ph of productHistories) {
      if (!isWithinRange(ph.createdAt)) continue;
      if (!relevantActions.has(ph.action)) continue;

      const d = ph.details || {};
      const entryColor = ph.color || d.color || null;
      const entrySize = ph.size || d.size || d.newSize || null;
      const entryBarcode = d.barcode || null;

      if (ph.action === "color_added" || ph.action === "color_removed") {
        if (
          queryScope === "barcode" &&
          normColor(entryColor) !== targetColorNorm
        ) {
          continue;
        }
      } else if (!matchesScopeHistory(entryColor, entrySize, entryBarcode)) {
        continue;
      }

      let quantityChange = 0;
      let affectsStock = false;
      let typeLabel = "تعديل المنتج";
      let detailsText = "";

      if (ph.action === "stock_changed") {
        quantityChange = Number(d.changeAmount) || 0;
        affectsStock = true;
        typeLabel = "تعديل مخزون (تحديث المنتج)";
        detailsText = `تعديل الكمية من ${d.oldQuantity ?? "?"} إلى ${d.newQuantity ?? "?"}`;
        if (entryBarcode && normBc(entryBarcode) !== trimmedBarcode && queryScope === "barcode") {
          detailsText += ` (باركود وقت التعديل: ${entryBarcode})`;
        }
      } else if (ph.action === "size_added") {
        quantityChange = Number(d.quantity) || 0;
        affectsStock = quantityChange !== 0;
        typeLabel = "إضافة مقاس جديد";
        detailsText = `تمت إضافة المقاس "${entrySize || ""}" بكمية أولية ${d.quantity ?? 0}`;
      } else if (ph.action === "size_removed") {
        quantityChange = -(Number(d.oldQuantity) || 0);
        affectsStock = quantityChange !== 0;
        typeLabel = "حذف مقاس";
        detailsText = `تم حذف المقاس "${entrySize || ""}" (كانت كميته ${d.oldQuantity ?? 0})`;
      } else if (ph.action === "size_updated") {
        typeLabel = "تغيير اسم المقاس";
        detailsText = `تغيير الاسم من "${d.oldSize || ""}" إلى "${d.newSize || ""}"`;
      } else if (ph.action === "color_added") {
        typeLabel = "إضافة لون للمنتج";
        detailsText = `إضافة اللون (${d.sizesCount ?? 0} مقاسات)`;
      } else if (ph.action === "color_removed") {
        typeLabel = "حذف لون من المنتج";
        detailsText = `حذف اللون (${d.sizesCount ?? 0} مقاسات)`;
      }

      const variantMatch = allVariants.find(
        (v) =>
          normColor(v.color) === normColor(entryColor) &&
          normSize(v.size) === normSize(entrySize)
      );

      transactions.push({
        id: `ph-${ph._id}`,
        date: ph.createdAt,
        category: "stock",
        type: ph.action,
        typeLabel,
        color: entryColor,
        size: entrySize,
        barcode: entryBarcode || variantMatch?.barcode || null,
        quantityChange,
        affectsStock,
        workerName: ph.worker?.name || "غير معروف",
        referenceCode: null,
        referenceId: null,
        link: null,
        details: detailsText,
        meta: d,
      });
    }

    // 3C. POS Sales & Sale Exchanges
    for (const s of sales) {
      const { initialItems, sortedExchanges } = reconstructInitialItems(
        s.items,
        s.exchanges
      );

      const prepaid = Number(s.prepaidAmount) || 0;
      const total = Number(s.total) || 0;
      const discount = Number(s.discountAmount) || 0;
      const netTotal = Math.max(0, total - discount);
      const isPendingPrepaid =
        !!s.isPrePaid && !s.isCancelled && !s.finalPaymentAt && prepaid < netTotal;

      // Initial sale event at s.createdAt
      if (isWithinRange(s.createdAt)) {
        for (let idx = 0; idx < initialItems.length; idx++) {
          const it = initialItems[idx];
          if (!matchesScopeItem(it)) continue;

          const qty = Number(it.quantity) || 1;
          let type = "sale_pos";
          let typeLabel = "بيع نقطة بيع (POS)";
          let detailsParts = [`السعر: ${Number(it.price || 0).toLocaleString("en-US")} دج`];

          if (discount > 0) {
            detailsParts.push(`تخفيض الفاتورة: ${discount.toLocaleString("en-US")} دج`);
          }

          if (s.isPrePaid) {
            if (s.isCancelled) {
              type = "sale_prepaid_completed";
              typeLabel = "بيع بعربون (أُلغي لاحقاً)";
              detailsParts.push(
                `عربون مدفوع: ${prepaid.toLocaleString("en-US")} دج (أُلغي الحجز لاحقاً وأُعيدت القطعة للمخزون)`
              );
            } else if (isPendingPrepaid) {
              type = "sale_prepaid_pending";
              typeLabel = "بيع بعربون (غير مكتمل)";
              detailsParts.push(
                `عربون مدفوع: ${prepaid.toLocaleString("en-US")} دج — متبقي: ${Math.max(0, netTotal - prepaid).toLocaleString("en-US")} دج`
              );
            } else {
              type = "sale_prepaid_completed";
              typeLabel = "بيع بعربون (مكتمل)";
              detailsParts.push(`دفع مسبق مكتمل (${netTotal.toLocaleString("en-US")} دج)`);
            }
          }

          if (s.isExchanged) {
            detailsParts.push("تم استبدال عنصر في هذه الفاتورة لاحقاً");
          }

          transactions.push({
            id: `sale-${s._id}-item-${idx}`,
            date: s.createdAt,
            category: s.isPrePaid ? "prepaid" : "sale",
            type,
            typeLabel,
            color: it.color,
            size: it.size,
            barcode: normBc(it.barcode),
            quantityChange: -qty,
            affectsStock: true,
            workerName: s.cashier?.name || "غير معروف",
            referenceCode: `#${s.barcode}`,
            referenceId: String(s._id),
            link: `/sales/${s._id}`,
            details: detailsParts.join(" | "),
            meta: {
              saleBarcode: s.barcode,
              price: it.price,
              total,
              discountAmount: discount,
              isPrePaid: !!s.isPrePaid,
              isPendingPrepaid,
              prepaidAmount: prepaid,
              finalPaymentAt: s.finalPaymentAt || null,
              finalCashier: s.finalCashier?.name || null,
              isExchanged: !!s.isExchanged,
            },
          });
        }
      }

      // If a prepaid sale had its final payment completed within the selected date range
      if (s.isPrePaid && s.finalPaymentAt && isWithinRange(s.finalPaymentAt)) {
        for (let idx = 0; idx < (s.items || []).length; idx++) {
          const it = s.items[idx];
          if (!matchesScopeItem(it)) continue;
          transactions.push({
            id: `sale-finalpay-${s._id}-item-${idx}`,
            date: s.finalPaymentAt,
            category: "prepaid",
            type: "sale_prepaid_final_payment",
            typeLabel: "إتمام دفع فاتورة عربون",
            color: it.color,
            size: it.size,
            barcode: normBc(it.barcode),
            quantityChange: 0,
            affectsStock: false,
            workerName: s.finalCashier?.name || s.cashier?.name || "غير معروف",
            referenceCode: `#${s.barcode}`,
            referenceId: String(s._id),
            link: `/sales/${s._id}`,
            details: `تم استكمال دفع المبلغ المتبقي (القطعة خُصمت من المخزون مسبقاً عند تسجيل العربون)`,
            meta: {
              saleBarcode: s.barcode,
              total,
              prepaidAmount: prepaid,
            },
          });
        }
      }

      // If a prepaid sale was cancelled within the selected date range (stock restored!)
      if (s.isCancelled && s.cancelledAt && isWithinRange(s.cancelledAt)) {
        for (let idx = 0; idx < (s.items || []).length; idx++) {
          const it = s.items[idx];
          if (!matchesScopeItem(it)) continue;
          const qty = Number(it.quantity) || 1;
          const fateText =
            s.prepaidFate === "refunded"
              ? `إرجاع مبلغ العربون (${prepaid.toLocaleString("en-US")} دج) للزبون`
              : `الاحتفاظ بمبلغ العربون (${prepaid.toLocaleString("en-US")} دج) للمتجر`;
          transactions.push({
            id: `sale-cancelled-${s._id}-item-${idx}`,
            date: s.cancelledAt,
            category: "prepaid",
            type: "sale_prepaid_cancelled",
            typeLabel: "إلغاء حجز عربون (إرجاع للمخزون)",
            color: it.color,
            size: it.size,
            barcode: normBc(it.barcode),
            quantityChange: +qty,
            affectsStock: true,
            workerName: s.cancelledBy?.name || s.cashier?.name || "الأدمن",
            referenceCode: `#${s.barcode}`,
            referenceId: String(s._id),
            link: `/sales/${s._id}`,
            details: `تم إلغاء حجز الفاتورة وإرجاع القطعة للمخزون | ${fateText}${s.cancellationNote ? ` | ملاحظة: ${s.cancellationNote}` : ""}`,
            meta: {
              saleBarcode: s.barcode,
              prepaidAmount: prepaid,
              prepaidFate: s.prepaidFate,
              cancellationNote: s.cancellationNote || "",
            },
          });
        }
      }

      // Sale Exchanges
      for (let eIdx = 0; eIdx < sortedExchanges.length; eIdx++) {
        const ex = sortedExchanges[eIdx];
        const exDate = ex.exchangedAt || s.exchangedAt || s.updatedAt;
        if (!isWithinRange(exDate)) continue;

        const exWorker = s.exchangeCashier?.name || s.cashier?.name || "غير معروف";

        if (matchesScopeItem(ex.originalItem)) {
          const qty = Number(ex.originalItem.quantity) || 1;
          transactions.push({
            id: `sale-ex-in-${s._id}-${eIdx}`,
            date: exDate,
            category: "exchange",
            type: "sale_exchange_return",
            typeLabel: "استبدال فاتورة (إرجاع للمخزون)",
            color: ex.originalItem.color,
            size: ex.originalItem.size,
            barcode: normBc(ex.originalItem.barcode),
            quantityChange: +qty,
            affectsStock: true,
            workerName: exWorker,
            referenceCode: `#${s.barcode}`,
            referenceId: String(s._id),
            link: `/sales/${s._id}`,
            details: `تم إرجاع القطعة واستبدالها بالباركود ${ex.exchangedWith?.barcode || "-"} (${ex.exchangedWith?.size || ""})`,
            meta: {
              saleBarcode: s.barcode,
              exchangedWithBarcode: ex.exchangedWith?.barcode,
              priceDifference: ex.priceDifference,
            },
          });
        }

        if (matchesScopeItem(ex.exchangedWith)) {
          const qty = Number(ex.exchangedWith.quantity) || 1;
          transactions.push({
            id: `sale-ex-out-${s._id}-${eIdx}`,
            date: exDate,
            category: "exchange",
            type: "sale_exchange_out",
            typeLabel: "استبدال فاتورة (خروج بديل)",
            color: ex.exchangedWith.color,
            size: ex.exchangedWith.size,
            barcode: normBc(ex.exchangedWith.barcode),
            quantityChange: -qty,
            affectsStock: true,
            workerName: exWorker,
            referenceCode: `#${s.barcode}`,
            referenceId: String(s._id),
            link: `/sales/${s._id}`,
            details: `تم سحب القطعة كبديل عن الباركود ${ex.originalItem?.barcode || "-"} (${ex.originalItem?.size || ""})`,
            meta: {
              saleBarcode: s.barcode,
              originalBarcode: ex.originalItem?.barcode,
              priceDifference: ex.priceDifference,
            },
          });
        }
      }
    }

    // 3D. Online Orders & Order Exchanges
    for (const o of orders) {
      const { initialItems, sortedExchanges } = reconstructInitialItems(
        o.items,
        o.exchanges
      );

      const orderInDateRange =
        isWithinRange(o.createdAt) ||
        (o.statusUpdatedAt && isWithinRange(o.statusUpdatedAt));

      if (orderInDateRange) {
        for (let idx = 0; idx < initialItems.length; idx++) {
          const it = initialItems[idx];
          if (!matchesScopeItem(it)) continue;

          const qty = Number(it.quantity) || 1;
          const isUnconfirmed = o.status === "غير مؤكدة";
          const isReturned = o.status === "ارجاع";
          const deductsStock = !isUnconfirmed && !isReturned;

          let type = "order_active";
          let typeLabel = `طلبية أونلاين (${o.status})`;
          let quantityChange = -qty;

          if (isUnconfirmed) {
            type = "order_unconfirmed";
            typeLabel = "طلبية غير مؤكدة (حجز فقط)";
            quantityChange = 0;
          } else if (isReturned) {
            type = "order_returned";
            typeLabel = "طلبية مرتجعة (أُعيدت للمخزون)";
            quantityChange = 0;
          }

          const detailsParts = [
            `الزبون: ${o.fullName}`,
            `الولاية: ${o.state}`,
            `المصدر: ${o.source || "أخرى"}`,
            `الكمية بالطلبية: ${qty}`,
          ];
          if (o.handedToShipping) {
            detailsParts.push("سُلمت للتوصيل");
          }
          if (isUnconfirmed) {
            detailsParts.push("لا تخصم من المخزون الفعلي حتى التأكيد");
          } else if (isReturned) {
            detailsParts.push("تم إرجاع الكمية للمخزون بعد الإرجاع");
          }

          transactions.push({
            id: `order-${o._id}-item-${idx}`,
            date: o.createdAt,
            category: "order",
            type,
            typeLabel,
            color: it.color,
            size: it.size,
            barcode: normBc(it.barcode),
            quantityChange,
            affectsStock: deductsStock,
            workerName: o.createdBy?.name || "غير معروف",
            referenceCode: `طلبية #${o.orderNumber}`,
            referenceId: String(o._id),
            link: `/orders/edit/${o._id}`,
            details: detailsParts.join(" | "),
            meta: {
              orderNumber: o.orderNumber,
              status: o.status,
              fullName: o.fullName,
              phone: o.phone,
              state: o.state,
              source: o.source,
              orderQuantity: qty,
              handedToShipping: !!o.handedToShipping,
              isPaid: !!o.isPaid,
              statusUpdatedAt: o.statusUpdatedAt || null,
            },
          });
        }
      }

      // Order Exchanges
      for (let eIdx = 0; eIdx < sortedExchanges.length; eIdx++) {
        const ex = sortedExchanges[eIdx];
        const exDate = ex.exchangedAt || o.exchangedAt || o.updatedAt;
        if (!isWithinRange(exDate)) continue;

        const exWorker = o.exchangeCashier?.name || o.createdBy?.name || "غير معروف";

        if (matchesScopeItem(ex.originalItem)) {
          const qty = Number(ex.originalItem.quantity) || 1;
          transactions.push({
            id: `order-ex-in-${o._id}-${eIdx}`,
            date: exDate,
            category: "exchange",
            type: "order_exchange_return",
            typeLabel: "استبدال طلبية (إرجاع للمخزون)",
            color: ex.originalItem.color,
            size: ex.originalItem.size,
            barcode: normBc(ex.originalItem.barcode),
            quantityChange: +qty,
            affectsStock: true,
            workerName: exWorker,
            referenceCode: `طلبية #${o.orderNumber}`,
            referenceId: String(o._id),
            link: `/orders/edit/${o._id}`,
            details: `إرجاع قطعة من طلبية الزبون ${o.fullName} واستبدالها بالباركود ${ex.exchangedWith?.barcode || "-"}`,
            meta: {
              orderNumber: o.orderNumber,
              exchangedWithBarcode: ex.exchangedWith?.barcode,
            },
          });
        }

        if (matchesScopeItem(ex.exchangedWith)) {
          const qty = Number(ex.exchangedWith.quantity) || 1;
          transactions.push({
            id: `order-ex-out-${o._id}-${eIdx}`,
            date: exDate,
            category: "exchange",
            type: "order_exchange_out",
            typeLabel: "استبدال طلبية (خروج بديل)",
            color: ex.exchangedWith.color,
            size: ex.exchangedWith.size,
            barcode: normBc(ex.exchangedWith.barcode),
            quantityChange: -qty,
            affectsStock: true,
            workerName: exWorker,
            referenceCode: `طلبية #${o.orderNumber}`,
            referenceId: String(o._id),
            link: `/orders/edit/${o._id}`,
            details: `سحب بديل لطلبية الزبون ${o.fullName} بدلاً من الباركود ${ex.originalItem?.barcode || "-"}`,
            meta: {
              orderNumber: o.orderNumber,
              originalBarcode: ex.originalItem?.barcode,
            },
          });
        }
      }
    }

    // Sort chronologically ascending (oldest first)
    transactions.sort((a, b) => new Date(a.date) - new Date(b.date));

    // 4. Calculate summary statistics for the selected date range
    let totalAdded = 0;
    let totalDeducted = 0;
    let salesCount = 0;
    let prepaidCount = 0;
    let ordersCount = 0;
    let manualEditsCount = 0;
    let exchangesCount = 0;

    for (const tx of transactions) {
      if (tx.affectsStock) {
        if (tx.quantityChange > 0) totalAdded += tx.quantityChange;
        if (tx.quantityChange < 0) totalDeducted += Math.abs(tx.quantityChange);
      }
      if (tx.category === "sale") salesCount++;
      else if (tx.category === "prepaid") prepaidCount++;
      else if (tx.category === "order") ordersCount++;
      else if (tx.category === "stock") manualEditsCount++;
      else if (tx.category === "exchange") exchangesCount++;
    }

    const selectedVariantObj = allVariants.find((v) => v.isSelected) || {
      color: matchedColor.color,
      size: matchedSize.size,
      barcode: trimmedBarcode,
      physicalQuantity: Number(matchedSize.quantity) || 0,
      reservedQuantity: 0,
      availableQuantity: Number(matchedSize.quantity) || 0,
      pendingPrepaidQuantity: 0,
      image: matchedColor.images?.[0] || null,
      isSelected: true,
    };

    const firstProductImage =
      selectedVariantObj.image ||
      (product.colors || []).find((c) => c.images && c.images.length > 0)?.images?.[0] ||
      null;

    return res.json({
      success: true,
      data: {
        query: {
          barcode: trimmedBarcode,
          from: from || null,
          to: to || null,
          scope: queryScope,
        },
        product: {
          _id: product._id,
          name: product.name,
          price: product.price,
          originalPrice: product.originalPrice,
          fabric: product.fabric || "",
          soldCount: product.soldCount || 0,
          totalProductStock,
          categories: (product.category || []).map((c) => c?.name || c).filter(Boolean),
          image: firstProductImage,
          createdAt: productCreatedDate,
          updatedAt: product.updatedAt,
        },
        variant: selectedVariantObj,
        allVariants,
        diagnostics: {
          isBarcodeUnique: duplicateOccurrences.length === 1,
          duplicateOccurrences: duplicateOccurrences.length > 1 ? duplicateOccurrences : [],
          pendingPrepaidSales: pendingPrepaidDiagnostic,
          unconfirmedOrders: unconfirmedOrdersDiagnostic,
        },
        summary: {
          totalTransactions: transactions.length,
          totalAdded,
          totalDeducted,
          netChange: totalAdded - totalDeducted,
          salesCount,
          prepaidCount,
          ordersCount,
          manualEditsCount,
          exchangesCount,
        },
        transactions,
      },
    });
  } catch (error) {
    console.error("Error fetching barcode transactions:", error);
    return res.status(500).json({
      success: false,
      message: "حدث خطأ أثناء جلب سجل معاملات الباركود",
    });
  }
};

