const Sale = require("../models/Sale");
const Order = require("../models/Order");
const Product = require("../models/Product");
const StockHistory = require("../models/StockHistory");
const ProductHistory = require("../models/ProductHistory");
const Expense = require("../models/Expense");
const RevenuesChanges = require("../models/RevenuesChanges");
const BonusAdjustment = require("../models/BonusAdjustment");
const BonusPeriod = require("../models/BonusPeriod");
const Coordination = require("../models/Coordination");

// Algeria local timezone is UTC+1 year-round (no DST)
function getAlgeriaTodayStr() {
  const dz = new Date(Date.now() + 60 * 60 * 1000);
  return dz.toISOString().slice(0, 10);
}

function formatAlgeriaDateStr(dateVal) {
  if (!dateVal) return "";
  const d = new Date(dateVal);
  if (isNaN(d.getTime())) return "";
  const dz = new Date(d.getTime() + 60 * 60 * 1000);
  return dz.toISOString().slice(0, 10);
}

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

function formatProductItem(it) {
  if (!it) return null;
  const prodName =
    typeof it.product === "object" && it.product !== null
      ? it.product.name || "منتج"
      : "منتج";
  return {
    productId:
      typeof it.product === "object" && it.product !== null
        ? String(it.product._id || "")
        : String(it.product || ""),
    productName: prodName,
    barcode: it.barcode || "",
    color: it.color || "",
    size: it.size || "",
    quantity: Number(it.quantity) || 1,
    price: Number(it.price) || 0,
  };
}

const PRODUCT_FIELD_LABELS = {
  name: "الاسم",
  price: "سعر البيع",
  originalPrice: "السعر الأصلي",
  fabric: "القماش",
};

// GET /api/analytics/daily-activity?date=YYYY-MM-DD
exports.getDailyActivity = async (req, res) => {
  try {
    const requestedDate = req.query.date ? String(req.query.date).trim() : "";
    const dateStr = requestedDate || getAlgeriaTodayStr();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return res.status(400).json({
        success: false,
        message: "صيغة التاريخ غير صالحة، يجب أن تكون YYYY-MM-DD",
      });
    }

    const dayStart = new Date(`${dateStr}T00:00:00.000+01:00`);
    const dayEnd = new Date(`${dateStr}T23:59:59.999+01:00`);

    if (isNaN(dayStart.getTime()) || isNaN(dayEnd.getTime())) {
      return res.status(400).json({
        success: false,
        message: "التاريخ المحدد غير صالح",
      });
    }

    const dateCond = { $gte: dayStart, $lte: dayEnd };
    const isOnDay = (val) => {
      if (!val) return false;
      const d = new Date(val);
      return !isNaN(d.getTime()) && d >= dayStart && d <= dayEnd;
    };

    // Fetch all activity collections in parallel
    const [
      sales,
      orders,
      newProducts,
      stockHistories,
      productHistories,
      expenses,
      revenuesChanges,
      bonusAdjustments,
      paidBonusPeriods,
      coordinations,
    ] = await Promise.all([
      Sale.find({
        $or: [
          { createdAt: dateCond },
          { finalPaymentAt: dateCond },
          { cancelledAt: dateCond },
          { exchangedAt: dateCond },
          { "exchanges.exchangedAt": dateCond },
        ],
      })
        .populate("cashier", "name")
        .populate("exchangeCashier", "name")
        .populate("finalCashier", "name")
        .populate("cancelledBy", "name")
        .populate("items.product", "name")
        .populate("exchanges.originalItem.product", "name")
        .populate("exchanges.exchangedWith.product", "name")
        .sort({ createdAt: 1 })
        .lean(),

      Order.find({
        $or: [
          { createdAt: dateCond },
          { statusUpdatedAt: dateCond },
          { "statusHistory.changedAt": dateCond },
          { exchangedAt: dateCond },
          { "exchanges.exchangedAt": dateCond },
        ],
      })
        .populate("createdBy", "name")
        .populate("exchangeCashier", "name")
        .populate("statusHistory.changedBy", "name")
        .populate("items.product", "name")
        .populate("exchanges.originalItem.product", "name")
        .populate("exchanges.exchangedWith.product", "name")
        .sort({ createdAt: 1 })
        .lean(),

      Product.find({ createdAt: dateCond })
        .populate("category", "name")
        .sort({ createdAt: 1 })
        .lean(),

      StockHistory.find({ createdAt: dateCond })
        .populate("worker", "name")
        .sort({ createdAt: 1 })
        .lean(),

      ProductHistory.find({ createdAt: dateCond })
        .populate("worker", "name")
        .sort({ createdAt: 1 })
        .lean(),

      Expense.find({ createdAt: dateCond })
        .populate("user", "name role")
        .sort({ createdAt: 1 })
        .lean(),

      RevenuesChanges.find({ createdAt: dateCond })
        .populate("user", "name")
        .sort({ createdAt: 1 })
        .lean(),

      BonusAdjustment.find({ createdAt: dateCond })
        .populate("createdBy", "name")
        .populate({
          path: "period",
          select: "user",
          populate: { path: "user", select: "name" },
        })
        .sort({ createdAt: 1 })
        .lean(),

      BonusPeriod.find({ paidAt: dateCond })
        .populate("user", "name")
        .populate("paidBy", "name")
        .sort({ paidAt: 1 })
        .lean(),

      Coordination.find({ createdAt: dateCond })
        .populate("createdBy", "name")
        .sort({ createdAt: 1 })
        .lean(),
    ]);

    const events = [];

    // Summary counters
    const summary = {
      totalEvents: 0,
      sales: {
        count: 0,
        prepaidCount: 0,
        finalPaymentsCount: 0,
        cancelledPrepaidCount: 0,
        revenueTotal: 0,
        itemsSold: 0,
      },
      orders: {
        createdCount: 0,
        statusChangesCount: 0,
        confirmedCount: 0,
        deliveredCount: 0,
        returnedCount: 0,
        totalOrdersValue: 0,
      },
      exchanges: {
        totalCount: 0,
        saleExchangesCount: 0,
        orderExchangesCount: 0,
        netPriceDiff: 0,
      },
      inventory: {
        newProductsCount: 0,
        stockChangesCount: 0,
        otherProductEditsCount: 0,
        totalStockAdded: 0,
        totalStockRemoved: 0,
      },
      expenses: {
        totalCount: 0,
        totalAmount: 0,
        generalCount: 0,
        generalAmount: 0,
        fixedCount: 0,
        fixedAmount: 0,
        adminCount: 0,
        adminAmount: 0,
      },
      register: {
        changesCount: 0,
        netAmount: 0,
        cashIn: 0,
        cashOut: 0,
      },
      bonuses: {
        adjustmentsCount: 0,
        paidCount: 0,
        totalPaid: 0,
      },
      coordinationsCount: 0,
    };

    /* ──────────────────────────────────────────────────────────
       1. SALES (POS, PREPAID, FINAL PAYMENT, EXCHANGES)
    ────────────────────────────────────────────────────────── */
    for (const s of sales) {
      const { initialItems, sortedExchanges } = reconstructInitialItems(
        s.items,
        s.exchanges
      );
      const discount = Number(s.discountAmount) || 0;
      const prepaid = Number(s.prepaidAmount) || 0;
      const currentTotal = Number(s.total) || 0;
      const netTotal = Math.max(0, currentTotal - discount);
      const totalBeforeEx =
        s.totalBeforeExchange != null && s.totalBeforeExchange > 0
          ? Number(s.totalBeforeExchange)
          : currentTotal;

      // 1A. Sale creation event
      if (isOnDay(s.createdAt)) {
        const formattedItems = initialItems.map(formatProductItem).filter(Boolean);
        const qtySum = formattedItems.reduce((sum, it) => sum + it.quantity, 0);
        const isPendingPrepaid =
          !!s.isPrePaid &&
          !s.isCancelled &&
          !s.finalPaymentAt &&
          prepaid < netTotal;

        if (s.isPrePaid) {
          summary.sales.prepaidCount++;
          summary.sales.revenueTotal += prepaid;
        } else {
          summary.sales.count++;
          summary.sales.revenueTotal += Math.max(0, totalBeforeEx - discount);
        }
        summary.sales.itemsSold += qtySum;

        const detailsParts = [];
        if (s.isPrePaid) {
          detailsParts.push(`الإجمالي: ${currentTotal.toLocaleString("en-US")} دج`);
          if (discount > 0) detailsParts.push(`تخفيض: ${discount.toLocaleString("en-US")} دج`);
          detailsParts.push(`العربون المدفوع: ${prepaid.toLocaleString("en-US")} دج`);
          if (isPendingPrepaid) {
            detailsParts.push(
              `المتبقي: ${Math.max(0, netTotal - prepaid).toLocaleString("en-US")} دج`
            );
          } else {
            detailsParts.push("مكتمل الدفع");
          }
        } else {
          const netSale = Math.max(0, totalBeforeEx - discount);
          detailsParts.push(`الصافي: ${netSale.toLocaleString("en-US")} دج`);
          if (discount > 0) {
            detailsParts.push(`تخفيض: ${discount.toLocaleString("en-US")} دج`);
          }
          detailsParts.push(`عدد القطع: ${qtySum}`);
        }

        events.push({
          id: `sale-${s._id}`,
          timestamp: s.createdAt,
          category: "sales",
          type: s.isPrePaid
            ? isPendingPrepaid
              ? "sale_prepaid_pending"
              : "sale_prepaid"
            : "sale_pos",
          typeLabel: s.isPrePaid
            ? isPendingPrepaid
              ? "بيع بعربون (دفع مسبق)"
              : "بيع بدفع مسبق (مكتمل)"
            : "بيع نقطة بيع (POS)",
          title: `فاتورة بيع #${s.barcode}`,
          details: detailsParts.join(" | "),
          workerName: s.cashier?.name || "غير معروف",
          referenceCode: `#${s.barcode}`,
          link: `/sales/${s._id}`,
          amount: s.isPrePaid ? prepaid : Math.max(0, totalBeforeEx - discount),
          amountDirection: "in",
          quantityChange: -qtySum,
          items: formattedItems,
        });
      }

      // 1B. Prepaid final payment completed today
      if (s.isPrePaid && s.finalPaymentAt && isOnDay(s.finalPaymentAt)) {
        const remainingPaid = Math.max(0, netTotal - prepaid);
        summary.sales.finalPaymentsCount++;
        summary.sales.revenueTotal += remainingPaid;

        const createdDay = formatAlgeriaDateStr(s.createdAt);
        const sameDayNote =
          createdDay !== dateStr ? ` (فاتورة أُنشئت يوم ${createdDay})` : "";

        events.push({
          id: `sale-finalpay-${s._id}`,
          timestamp: s.finalPaymentAt,
          category: "sales",
          type: "sale_final_payment",
          typeLabel: "إتمام دفع فاتورة عربون",
          title: `إتمام دفع الفاتورة #${s.barcode}`,
          details: `تم تحصيل المبلغ المتبقي: ${remainingPaid.toLocaleString("en-US")} دج (الصافي بعد التخفيض: ${netTotal.toLocaleString("en-US")} دج)${sameDayNote}`,
          workerName: s.finalCashier?.name || s.cashier?.name || "غير معروف",
          referenceCode: `#${s.barcode}`,
          link: `/sales/${s._id}`,
          amount: remainingPaid,
          amountDirection: "in",
          quantityChange: null,
          items: (s.items || []).map(formatProductItem).filter(Boolean),
        });
      }

      // 1B2. Prepaid reservation cancelled today
      if (s.isCancelled && s.cancelledAt && isOnDay(s.cancelledAt)) {
        const returnedItems = (s.items || []).map(formatProductItem).filter(Boolean);
        const returnedQty = returnedItems.reduce((sum, it) => sum + it.quantity, 0);
        const isRefunded = s.prepaidFate === "refunded";

        summary.sales.cancelledPrepaidCount++;
        if (isRefunded) {
          summary.sales.revenueTotal -= prepaid;
        }

        const createdDay = formatAlgeriaDateStr(s.createdAt);
        const sameDayNote =
          createdDay !== dateStr ? ` | فاتورة أُنشئت يوم ${createdDay}` : "";
        const fateText = isRefunded
          ? `تم إرجاع مبلغ العربون (${prepaid.toLocaleString("en-US")} دج) للزبون`
          : `تم الاحتفاظ بمبلغ العربون (${prepaid.toLocaleString("en-US")} دج) للمتجر`;
        const noteText = s.cancellationNote ? ` | ملاحظة: ${s.cancellationNote}` : "";

        events.push({
          id: `sale-cancelled-${s._id}`,
          timestamp: s.cancelledAt,
          category: "sales",
          type: isRefunded
            ? "sale_prepaid_cancelled_refunded"
            : "sale_prepaid_cancelled_kept",
          typeLabel: isRefunded
            ? "إلغاء عربون (إرجاع المبلغ)"
            : "إلغاء عربون (الاحتفاظ بالمبلغ)",
          title: `إلغاء حجز الفاتورة #${s.barcode}`,
          details: `أُعيدت ${returnedQty} قطعة للمخزون تلقائياً | ${fateText}${noteText}${sameDayNote}`,
          workerName: s.cancelledBy?.name || s.cashier?.name || "الأدمن",
          referenceCode: `#${s.barcode}`,
          link: `/sales/${s._id}`,
          amount: prepaid > 0 ? prepaid : null,
          amountDirection: isRefunded ? "out" : "neutral",
          quantityChange: returnedQty > 0 ? +returnedQty : null,
          items: returnedItems,
        });
      }

      // 1C. Sale exchanges today
      for (let eIdx = 0; eIdx < sortedExchanges.length; eIdx++) {
        const ex = sortedExchanges[eIdx];
        const exTime = ex.exchangedAt || s.exchangedAt || s.updatedAt;
        if (!isOnDay(exTime)) continue;

        const orig = formatProductItem(ex.originalItem);
        const repl = formatProductItem(ex.exchangedWith);
        const diff = Number(ex.priceDifference) || 0;

        summary.exchanges.totalCount++;
        summary.exchanges.saleExchangesCount++;
        summary.exchanges.netPriceDiff += diff;

        const diffText =
          diff > 0
            ? `فارق لصالح المحل: +${diff.toLocaleString("en-US")} دج`
            : diff < 0
              ? `فارق للزبون: ${diff.toLocaleString("en-US")} دج`
              : "بدون فارق سعر";

        events.push({
          id: `sale-ex-${s._id}-${eIdx}`,
          timestamp: exTime,
          category: "exchanges",
          type: "sale_exchange",
          typeLabel: "استبدال في فاتورة بيع",
          title: `استبدال في الفاتورة #${s.barcode}`,
          details: `إرجاع: ${orig?.productName || "منتج"} (${orig?.size || "-"} / ${orig?.barcode || "-"}) ← استبدال بـ: ${repl?.productName || "منتج"} (${repl?.size || "-"} / ${repl?.barcode || "-"}) | ${diffText}`,
          workerName: s.exchangeCashier?.name || s.cashier?.name || "غير معروف",
          referenceCode: `#${s.barcode}`,
          link: `/sales/${s._id}`,
          amount: diff !== 0 ? Math.abs(diff) : null,
          amountDirection: diff > 0 ? "in" : diff < 0 ? "out" : "neutral",
          quantityChange: null,
          exchangePair: { original: orig, replacement: repl },
        });
      }
    }

    /* ──────────────────────────────────────────────────────────
       2. ORDERS (CREATED, STATUS CHANGES, SHIPPING, EXCHANGES)
    ────────────────────────────────────────────────────────── */
    for (const o of orders) {
      const { initialItems, sortedExchanges } = reconstructInitialItems(
        o.items,
        o.exchanges
      );
      const formattedItems = initialItems.map(formatProductItem).filter(Boolean);
      const qtySum = formattedItems.reduce((sum, it) => sum + it.quantity, 0);
      const historyList = Array.isArray(o.statusHistory) ? o.statusHistory : [];

      // 2A. Order created today
      if (isOnDay(o.createdAt)) {
        summary.orders.createdCount++;
        summary.orders.totalOrdersValue += Number(o.total) || 0;

        const creationEntry = historyList.find((h) => h.fromStatus === null);
        const initialStatus = creationEntry?.toStatus || o.status;
        const statusChangedLater =
          (historyList.some((h) => h.fromStatus !== null && h.fromStatus !== h.toStatus)) ||
          (o.statusUpdatedAt &&
            Math.abs(new Date(o.statusUpdatedAt) - new Date(o.createdAt)) > 5000);

        const detailsParts = [
          `الزبون: ${o.fullName} (${o.state})`,
          `المصدر: ${o.source || "أخرى"}`,
          `التوصيل: ${o.deliveryType || "-"}`,
          `الإجمالي: ${(Number(o.total) || 0).toLocaleString("en-US")} دج`,
          statusChangedLater && !creationEntry
            ? `الحالة الحالية: ${o.status}`
            : `الحالة عند الإنشاء: ${initialStatus}`,
        ];

        events.push({
          id: `order-created-${o._id}`,
          timestamp: o.createdAt,
          category: "orders",
          type: "order_created",
          typeLabel: "إنشاء طلبية أونلاين",
          title: `طلبية جديدة #${o.orderNumber} — ${o.fullName}`,
          details: detailsParts.join(" | "),
          workerName: o.createdBy?.name || "غير معروف",
          referenceCode: `طلبية #${o.orderNumber}`,
          link: `/orders/edit/${o._id}`,
          amount: Number(o.total) || 0,
          amountDirection: "neutral",
          quantityChange:
            initialStatus !== "غير مؤكدة" && initialStatus !== "ارجاع"
              ? -qtySum
              : null,
          orderStatus: initialStatus,
          items: formattedItems,
        });
      }

      // 2B. Order status & shipping transitions today
      const nonInitialHistory = historyList.filter((h) => h.fromStatus !== null);

      if (nonInitialHistory.length > 0) {
        for (let hIdx = 0; hIdx < nonInitialHistory.length; hIdx++) {
          const h = nonInitialHistory[hIdx];
          if (!isOnDay(h.changedAt)) continue;

          summary.orders.statusChangesCount++;
          const isStatusTransition = h.fromStatus !== h.toStatus;

          if (isStatusTransition) {
            if (h.toStatus === "مؤكدة") summary.orders.confirmedCount++;
            else if (h.toStatus === "تم الاستلام") summary.orders.deliveredCount++;
            else if (h.toStatus === "ارجاع") summary.orders.returnedCount++;
          }

          const createdDay = formatAlgeriaDateStr(o.createdAt);
          const createdNote =
            createdDay !== dateStr ? ` | أُنشئت يوم ${createdDay}` : "";

          let typeLabel = "تغيير حالة طلبية";
          let title = `طلبية #${o.orderNumber}: ${h.fromStatus} ← ${h.toStatus}`;
          let eventType = "order_status_changed";
          let stockDelta = null;

          if (isStatusTransition) {
            if (h.fromStatus === "غير مؤكدة" && h.toStatus === "مؤكدة") {
              typeLabel = "تأكيد طلبية";
              title = `تأكيد الطلبية #${o.orderNumber} (غير مؤكدة ← مؤكدة)`;
              eventType = "order_confirmed";
            } else if (h.toStatus === "تم الاستلام") {
              typeLabel = "استلام طلبية";
              title = `استلام الطلبية #${o.orderNumber} (${h.fromStatus} ← تم الاستلام)`;
              eventType = "order_delivered";
            } else if (h.toStatus === "ارجاع") {
              typeLabel = "إرجاع طلبية";
              title = `إرجاع الطلبية #${o.orderNumber} (${h.fromStatus} ← ارجاع)`;
              eventType = "order_returned";
            } else if (h.toStatus === "قيد التوصيل") {
              typeLabel = "طلبية قيد التوصيل";
              title = `تحويل الطلبية #${o.orderNumber} (${h.fromStatus} ← قيد التوصيل)`;
            }

            const oldDeducted = h.fromStatus !== "غير مؤكدة" && h.fromStatus !== "ارجاع";
            const newDeducted = h.toStatus !== "غير مؤكدة" && h.toStatus !== "ارجاع";
            if (!oldDeducted && newDeducted) stockDelta = -qtySum;
            else if (oldDeducted && !newDeducted) stockDelta = +qtySum;
          } else {
            typeLabel = h.handedToShipping ? "تسليم للتوصيل" : "إلغاء تسليم للتوصيل";
            title = `${h.note || typeLabel} — طلبية #${o.orderNumber}`;
            eventType = "order_shipping";
          }

          events.push({
            id: `order-hist-${o._id}-${hIdx}`,
            timestamp: h.changedAt,
            category: "orders",
            type: eventType,
            typeLabel,
            title,
            details: `الزبون: ${o.fullName} (${o.state}) | الإجمالي: ${(Number(o.total) || 0).toLocaleString("en-US")} دج${h.note ? ` | ${h.note}` : ""}${createdNote}`,
            workerName: h.changedBy?.name || o.createdBy?.name || "غير معروف",
            referenceCode: `طلبية #${o.orderNumber}`,
            link: `/orders/edit/${o._id}`,
            amount: h.toStatus === "تم الاستلام" ? Number(o.total) || 0 : null,
            amountDirection: h.toStatus === "تم الاستلام" ? "in" : "neutral",
            quantityChange: stockDelta,
            orderStatus: h.toStatus,
            items: formattedItems,
          });
        }
      } else if (
        o.statusUpdatedAt &&
        isOnDay(o.statusUpdatedAt) &&
        Math.abs(new Date(o.statusUpdatedAt) - new Date(o.createdAt)) > 5000
      ) {
        // Legacy order without statusHistory: use statusUpdatedAt
        summary.orders.statusChangesCount++;
        if (o.status === "مؤكدة") summary.orders.confirmedCount++;
        else if (o.status === "تم الاستلام") summary.orders.deliveredCount++;
        else if (o.status === "ارجاع") summary.orders.returnedCount++;

        const createdDay = formatAlgeriaDateStr(o.createdAt);
        const createdNote =
          createdDay !== dateStr ? ` | أُنشئت يوم ${createdDay}` : "";

        let typeLabel = "تحديث حالة طلبية";
        let eventType = "order_status_changed";
        if (o.status === "مؤكدة") {
          typeLabel = "تأكيد طلبية";
          eventType = "order_confirmed";
        } else if (o.status === "تم الاستلام") {
          typeLabel = "استلام طلبية";
          eventType = "order_delivered";
        } else if (o.status === "ارجاع") {
          typeLabel = "إرجاع طلبية";
          eventType = "order_returned";
        }

        events.push({
          id: `order-status-${o._id}`,
          timestamp: o.statusUpdatedAt,
          category: "orders",
          type: eventType,
          typeLabel,
          title: `تحديث حالة الطلبية #${o.orderNumber} إلى «${o.status}»`,
          details: `الزبون: ${o.fullName} (${o.state}) | الإجمالي: ${(Number(o.total) || 0).toLocaleString("en-US")} دج${o.handedToShipping ? " | سُلمت للتوصيل" : ""}${createdNote}`,
          workerName: o.createdBy?.name || "غير معروف",
          referenceCode: `طلبية #${o.orderNumber}`,
          link: `/orders/edit/${o._id}`,
          amount: o.status === "تم الاستلام" ? Number(o.total) || 0 : null,
          amountDirection: o.status === "تم الاستلام" ? "in" : "neutral",
          quantityChange: null,
          orderStatus: o.status,
          items: formattedItems,
        });
      }

      // 2C. Order exchanges today
      for (let eIdx = 0; eIdx < sortedExchanges.length; eIdx++) {
        const ex = sortedExchanges[eIdx];
        const exTime = ex.exchangedAt || o.exchangedAt || o.updatedAt;
        if (!isOnDay(exTime)) continue;

        const orig = formatProductItem(ex.originalItem);
        const repl = formatProductItem(ex.exchangedWith);
        const diff = Number(ex.priceDifference) || 0;

        summary.exchanges.totalCount++;
        summary.exchanges.orderExchangesCount++;
        summary.exchanges.netPriceDiff += diff;

        const diffText =
          diff > 0
            ? `فارق لصالح المحل: +${diff.toLocaleString("en-US")} دج`
            : diff < 0
              ? `فارق للزبون: ${diff.toLocaleString("en-US")} دج`
              : "بدون فارق سعر";

        events.push({
          id: `order-ex-${o._id}-${eIdx}`,
          timestamp: exTime,
          category: "exchanges",
          type: "order_exchange",
          typeLabel: "استبدال في طلبية",
          title: `استبدال في الطلبية #${o.orderNumber} — ${o.fullName}`,
          details: `إرجاع: ${orig?.productName || "منتج"} (${orig?.size || "-"} / ${orig?.barcode || "-"}) ← استبدال بـ: ${repl?.productName || "منتج"} (${repl?.size || "-"} / ${repl?.barcode || "-"}) | ${diffText}`,
          workerName: o.exchangeCashier?.name || o.createdBy?.name || "غير معروف",
          referenceCode: `طلبية #${o.orderNumber}`,
          link: `/orders/edit/${o._id}`,
          amount: diff !== 0 ? Math.abs(diff) : null,
          amountDirection: diff > 0 ? "in" : diff < 0 ? "out" : "neutral",
          quantityChange: null,
          exchangePair: { original: orig, replacement: repl },
        });
      }
    }

    /* ──────────────────────────────────────────────────────────
       3. NEW PRODUCTS CREATED TODAY
    ────────────────────────────────────────────────────────── */
    const newProductCreatedTimeMap = new Map();
    for (const p of newProducts) {
      const pIdStr = String(p._id);
      const pTime = new Date(p.createdAt).getTime();
      newProductCreatedTimeMap.set(pIdStr, pTime);

      // Find creator from matching initial StockHistory entries (logged right after Product.save)
      const matchingInitLogs = stockHistories.filter(
        (sh) =>
          String(sh.productId) === pIdStr &&
          Math.abs(new Date(sh.createdAt).getTime() - pTime) < 10000
      );

      const creatorName = matchingInitLogs[0]?.worker?.name || "الأدمن";
      const colorsCount = (p.colors || []).length;
      let sizesCount = 0;
      let initialTotalStock = 0;
      let firstBarcode = "";

      if (matchingInitLogs.length > 0) {
        initialTotalStock = matchingInitLogs.reduce(
          (sum, sh) => sum + (Number(sh.changeAmount) || 0),
          0
        );
      }
      for (const c of p.colors || []) {
        for (const s of c.sizes || []) {
          sizesCount++;
          if (!firstBarcode && s.barcode) firstBarcode = s.barcode;
          if (matchingInitLogs.length === 0) {
            initialTotalStock += Number(s.quantity) || 0;
          }
        }
      }

      summary.inventory.newProductsCount++;
      summary.inventory.totalStockAdded += Math.max(0, initialTotalStock);

      events.push({
        id: `prod-new-${p._id}`,
        timestamp: p.createdAt,
        category: "inventory",
        type: "product_created",
        typeLabel: "إضافة منتج جديد",
        title: `منتج جديد: ${p.name}`,
        details: `سعر البيع: ${(Number(p.price) || 0).toLocaleString("en-US")} دج | السعر الأصلي: ${(Number(p.originalPrice) || 0).toLocaleString("en-US")} دج | ${colorsCount} ألوان و ${sizesCount} مقاسات | مخزون أولي: ${initialTotalStock} قطعة`,
        workerName: creatorName,
        referenceCode: firstBarcode || null,
        link: firstBarcode
          ? `/products/barcode-audit?barcode=${encodeURIComponent(firstBarcode)}`
          : `/products/edit/${p._id}`,
        amount: null,
        amountDirection: "neutral",
        quantityChange: initialTotalStock > 0 ? +initialTotalStock : null,
      });
    }

    /* ──────────────────────────────────────────────────────────
       4. QUICK STOCK ADJUSTMENTS (StockHistory)
    ────────────────────────────────────────────────────────── */
    for (const sh of stockHistories) {
      const pIdStr = String(sh.productId || "");
      const createdTime = newProductCreatedTimeMap.get(pIdStr);
      if (
        createdTime &&
        Math.abs(new Date(sh.createdAt).getTime() - createdTime) < 10000
      ) {
        // Already summarized inside product_created above
        continue;
      }

      const delta = Number(sh.changeAmount) || 0;
      const newQty = Number(sh.newQuantity) || 0;
      const oldQty = newQty - delta;

      summary.inventory.stockChangesCount++;
      if (delta > 0) summary.inventory.totalStockAdded += delta;
      else if (delta < 0) summary.inventory.totalStockRemoved += Math.abs(delta);

      events.push({
        id: `sh-${sh._id}`,
        timestamp: sh.createdAt,
        category: "inventory",
        type: "stock_manual",
        typeLabel: delta >= 0 ? "زيادة مخزون يدوية" : "تخفيض مخزون يدوي",
        title: `تعديل مخزون: ${sh.productName}`,
        details: `المقاس: ${sh.size} | اللون: ${sh.color} | من ${oldQty} إلى ${newQty}`,
        workerName: sh.worker?.name || "غير معروف",
        referenceCode: null,
        link: sh.productId ? `/products/edit/${sh.productId}` : null,
        amount: null,
        amountDirection: "neutral",
        quantityChange: delta,
        variantColor: sh.color,
        variantSize: sh.size,
      });
    }

    /* ──────────────────────────────────────────────────────────
       5. PRODUCT HISTORY (EDITS, STOCK CHANGES, COLORS, SIZES, DELETIONS)
    ────────────────────────────────────────────────────────── */
    for (const ph of productHistories) {
      const d = ph.details || {};
      const color = ph.color || d.color || null;
      const size = ph.size || d.size || d.newSize || null;
      const barcode = d.barcode || null;

      let typeLabel = "تحديث منتج";
      let title = `تعديل المنتج: ${ph.productName}`;
      let details = "";
      let quantityChange = null;

      switch (ph.action) {
        case "stock_changed": {
          const delta = Number(d.changeAmount) || 0;
          summary.inventory.stockChangesCount++;
          if (delta > 0) summary.inventory.totalStockAdded += delta;
          else if (delta < 0) summary.inventory.totalStockRemoved += Math.abs(delta);
          typeLabel = delta >= 0 ? "زيادة مخزون (تعديل منتج)" : "تخفيض مخزون (تعديل منتج)";
          title = `تغيير كمية: ${ph.productName}`;
          details = `المقاس: ${size || "-"} | من ${d.oldQuantity ?? "?"} إلى ${d.newQuantity ?? "?"}${barcode ? ` | باركود: ${barcode}` : ""}`;
          quantityChange = delta;
          break;
        }
        case "size_added": {
          const qty = Number(d.quantity) || 0;
          summary.inventory.stockChangesCount++;
          if (qty > 0) summary.inventory.totalStockAdded += qty;
          typeLabel = "إضافة مقاس جديد";
          title = `إضافة مقاس للمنتج: ${ph.productName}`;
          details = `المقاس: ${size || "-"} | الكمية: ${qty}${barcode ? ` | باركود: ${barcode}` : ""}`;
          quantityChange = qty > 0 ? +qty : null;
          break;
        }
        case "size_removed": {
          const oldQty = Number(d.oldQuantity) || 0;
          summary.inventory.stockChangesCount++;
          if (oldQty > 0) summary.inventory.totalStockRemoved += oldQty;
          typeLabel = "حذف مقاس";
          title = `حذف مقاس من المنتج: ${ph.productName}`;
          details = `المقاس المحذوف: ${size || "-"} | كانت الكمية: ${oldQty}`;
          quantityChange = oldQty > 0 ? -oldQty : null;
          break;
        }
        case "size_updated": {
          summary.inventory.otherProductEditsCount++;
          typeLabel = "تغيير اسم مقاس";
          title = `تعديل مقاس: ${ph.productName}`;
          details = `تغيير اسم المقاس من «${d.oldSize || "-"}» إلى «${d.newSize || "-"}»`;
          break;
        }
        case "color_added": {
          summary.inventory.otherProductEditsCount++;
          typeLabel = "إضافة لون جديد";
          title = `إضافة لون للمنتج: ${ph.productName}`;
          details = `اللون: ${color || "-"} (${d.sizesCount ?? 0} مقاسات، ${d.imagesCount ?? 0} صور)`;
          break;
        }
        case "color_removed": {
          summary.inventory.otherProductEditsCount++;
          typeLabel = "حذف لون";
          title = `حذف لون من المنتج: ${ph.productName}`;
          details = `اللون المحذوف: ${color || "-"} (${d.sizesCount ?? 0} مقاسات)`;
          break;
        }
        case "product_updated": {
          summary.inventory.otherProductEditsCount++;
          const fieldLabel = PRODUCT_FIELD_LABELS[d.field] || d.field || "بيانات";
          typeLabel = "تعديل بيانات منتج";
          title = `تعديل ${fieldLabel}: ${ph.productName}`;
          details = `من «${d.old ?? "-"}» إلى «${d.new ?? "-"}»`;
          break;
        }
        case "product_deleted": {
          summary.inventory.otherProductEditsCount++;
          typeLabel = "حذف منتج";
          title = `حذف المنتج: ${ph.productName}`;
          details = `عدد الألوان: ${d.colorsCount ?? 0} | المخزون الكلي قبل الحذف: ${d.totalStock ?? 0}`;
          if (d.totalStock > 0) {
            quantityChange = -Number(d.totalStock);
            summary.inventory.totalStockRemoved += Number(d.totalStock);
          }
          break;
        }
        case "image_added": {
          summary.inventory.otherProductEditsCount++;
          typeLabel = "إضافة صورة منتج";
          title = `إضافة صورة للمنتج: ${ph.productName}`;
          details = `تمت إضافة صورة للون ${color || "-"}`;
          break;
        }
        case "image_removed": {
          summary.inventory.otherProductEditsCount++;
          typeLabel = "حذف صورة منتج";
          title = `حذف صورة من المنتج: ${ph.productName}`;
          details = `تم حذف صورة من اللون ${color || "-"}`;
          break;
        }
        default: {
          summary.inventory.otherProductEditsCount++;
          details = JSON.stringify(d);
        }
      }

      events.push({
        id: `ph-${ph._id}`,
        timestamp: ph.createdAt,
        category: "inventory",
        type: ph.action,
        typeLabel,
        title,
        details,
        workerName: ph.worker?.name || "غير معروف",
        referenceCode: barcode,
        link: barcode
          ? `/products/barcode-audit?barcode=${encodeURIComponent(barcode)}`
          : ph.action !== "product_deleted" && ph.productId
            ? `/products/edit/${ph.productId}`
            : null,
        amount: null,
        amountDirection: "neutral",
        quantityChange,
        variantColor: color,
        variantSize: size,
      });
    }

    /* ──────────────────────────────────────────────────────────
       6. EXPENSES (GENERAL, FIXED, ADMIN)
    ────────────────────────────────────────────────────────── */
    for (const exp of expenses) {
      const amount = Number(exp.amount) || 0;
      summary.expenses.totalCount++;
      summary.expenses.totalAmount += amount;

      let type = "expense_general";
      let typeLabel = "مصروف عام";
      let link = "/expenses";
      let extraInfo = "";

      if (exp.isFixed) {
        type = "expense_fixed";
        typeLabel =
          exp.recurrence === "daily"
            ? "مصروف ثابت (يومي)"
            : "مصروف ثابت (شهري)";
        link = "/fixed-expenses";
        summary.expenses.fixedCount++;
        summary.expenses.fixedAmount += amount;
        if (exp.recurrence === "monthly" && exp.dueDay) {
          extraInfo = ` | يوم الاستحقاق: ${exp.dueDay} من كل شهر`;
        }
      } else if (exp.admin) {
        type = "expense_admin";
        typeLabel = "مصروف مسؤولين (أدمن)";
        link = "/admin-expenses";
        summary.expenses.adminCount++;
        summary.expenses.adminAmount += amount;
      } else {
        summary.expenses.generalCount++;
        summary.expenses.generalAmount += amount;
      }

      events.push({
        id: `exp-${exp._id}`,
        timestamp: exp.createdAt,
        category: "expenses",
        type,
        typeLabel,
        title: exp.description,
        details: `${typeLabel} بمبلغ ${amount.toLocaleString("en-US")} دج${extraInfo}`,
        workerName: exp.user?.name || "غير معروف",
        referenceCode: null,
        link,
        amount,
        amountDirection: "out",
        quantityChange: null,
      });
    }

    /* ──────────────────────────────────────────────────────────
       7. CASH REGISTER ADJUSTMENTS (RevenuesChanges / تعديل الماكينة)
    ────────────────────────────────────────────────────────── */
    for (const rc of revenuesChanges) {
      const amt = Number(rc.amount) || 0;
      summary.register.changesCount++;
      summary.register.netAmount += amt;
      if (amt > 0) summary.register.cashIn += amt;
      else if (amt < 0) summary.register.cashOut += Math.abs(amt);

      const isDeposit = amt >= 0;

      events.push({
        id: `rev-${rc._id}`,
        timestamp: rc.createdAt,
        category: "finance",
        type: isDeposit ? "register_in" : "register_out",
        typeLabel: isDeposit ? "إيداع في الماكينة" : "سحب من الماكينة",
        title: rc.description || (isDeposit ? "إيداع في الصندوق" : "سحب من الصندوق"),
        details: `${isDeposit ? "إضافة" : "سحب"} مبلغ ${Math.abs(amt).toLocaleString("en-US")} دج في تعديلات الماكينة`,
        workerName: rc.user?.name || "غير معروف",
        referenceCode: null,
        link: "/revenues-changes",
        amount: Math.abs(amt),
        amountDirection: isDeposit ? "in" : "out",
        quantityChange: null,
      });
    }

    /* ──────────────────────────────────────────────────────────
       8. BONUS ADJUSTMENTS & BONUS PAYOUTS
    ────────────────────────────────────────────────────────── */
    for (const adj of bonusAdjustments) {
      const amt = Number(adj.amount) || 0;
      const targetUserName = adj.period?.user?.name || "عاملة";
      summary.bonuses.adjustmentsCount++;

      const isCashDeduction = adj.type === "cash_deduction";
      events.push({
        id: `bonus-adj-${adj._id}`,
        timestamp: adj.createdAt,
        category: "finance",
        type: isCashDeduction ? "bonus_cash_deduction" : "bonus_adjustment",
        typeLabel: isCashDeduction ? "سحب نقدي من البونص" : "تعديل بونص",
        title: `${isCashDeduction ? "سحب من بونص" : "تعديل بونص"}: ${targetUserName}`,
        details: `السبب: ${adj.reason} | المبلغ: ${amt > 0 ? `+${amt.toLocaleString("en-US")}` : amt.toLocaleString("en-US")} دج`,
        workerName: adj.createdBy?.name || "غير معروف",
        referenceCode: null,
        link: adj.period?.user?._id ? `/users/${adj.period.user._id}` : "/users",
        amount: Math.abs(amt),
        amountDirection: amt < 0 ? "out" : "in",
        quantityChange: null,
      });
    }

    for (const bp of paidBonusPeriods) {
      const paidAmt = Number(bp.finalBonus) || 0;
      summary.bonuses.paidCount++;
      summary.bonuses.totalPaid += paidAmt;

      events.push({
        id: `bonus-paid-${bp._id}`,
        timestamp: bp.paidAt,
        category: "finance",
        type: "bonus_paid",
        typeLabel: "صرف بونص عاملة",
        title: `صرف بونص: ${bp.user?.name || "عاملة"}`,
        details: `المبلغ المصروف: ${paidAmt.toLocaleString("en-US")} دج${bp.note ? ` | ملاحظة: ${bp.note}` : ""}`,
        workerName: bp.paidBy?.name || "الأدمن",
        referenceCode: null,
        link: bp.user?._id ? `/users/${bp.user._id}` : "/users",
        amount: paidAmt,
        amountDirection: "out",
        quantityChange: null,
      });
    }

    /* ──────────────────────────────────────────────────────────
       9. COORDINATIONS CREATED TODAY
    ────────────────────────────────────────────────────────── */
    for (const coord of coordinations) {
      summary.coordinationsCount++;
      events.push({
        id: `coord-${coord._id}`,
        timestamp: coord.createdAt,
        category: "inventory",
        type: "coordination_created",
        typeLabel: "إضافة تنسيق جديد",
        title: `تنسيق جديد: ${coord.title}`,
        details: `${(coord.items || []).length} تنسيقات فرعية${coord.description ? ` | ${coord.description}` : ""}`,
        workerName: coord.createdBy?.name || "غير معروف",
        referenceCode: null,
        link: "/coordinations",
        amount: null,
        amountDirection: "neutral",
        quantityChange: null,
      });
    }

    // Sort strictly chronologically from morning to evening
    events.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    summary.totalEvents = events.length;

    // Build active workers breakdown for filtering
    const workersMap = new Map();
    for (const ev of events) {
      const w = ev.workerName || "غير معروف";
      workersMap.set(w, (workersMap.get(w) || 0) + 1);
    }
    const workersActivity = Array.from(workersMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);

    return res.json({
      success: true,
      data: {
        date: dateStr,
        today: getAlgeriaTodayStr(),
        isToday: dateStr === getAlgeriaTodayStr(),
        summary,
        workersActivity,
        events,
      },
    });
  } catch (error) {
    console.error("Error fetching daily activity:", error);
    return res.status(500).json({
      success: false,
      message: "حدث خطأ أثناء جلب ملخص نشاط اليوم",
    });
  }
};
