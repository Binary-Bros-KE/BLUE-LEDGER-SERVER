import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireDevice } from "../middleware/device-auth.js";
import { withTenantContext } from "../lib/tenant-context.js";
import {
  deliveryMethodCreateSchema,
  deliveryMethodDeleteSchema,
  deliveryMethodUpdateSchema,
  deliveryReorderSchema,
  productImageDeleteSchema,
  productImageUploadSchema,
  storeConfigUpdateSchema,
  themeImageUploadSchema,
  themeUpdateSchema,
  orderFulfilmentSchema,
  orderItemsEditSchema,
  orderGetSchema,
  orderLinkSaleSchema,
  orderListSchema,
  orderPaymentAddSchema,
  orderPaymentRemoveSchema,
  orderRefundSchema,
  orderSeenSchema,
  orderStatusSchema,
} from "../schemas/shop.js";
import * as orderService from "../services/shop-order-service.js";
import * as shopOwnerService from "../services/shop-owner-service.js";
import { getPesapalSettings, savePesapalSettings } from "../services/online-pesapal-service.js";
import { getOnlinePaymentsReport } from "../services/online-payments-report-service.js";

/**
 * Store-owner API — the desktop POS "Online Store" tab (see ECOMMERCE-ARCHITECTURE.md §6.3).
 * Device-authenticated exactly like /sync (requireDevice reads {tenantId, deviceId} from the body),
 * NOT Account/JWT — a POS install isn't an Account.
 *
 * Scope is deliberately narrow: publish state and online price/description overrides are plain
 * synced Product columns and never touch this router. What's here is only what the sync engine
 * can't carry — image *bytes* to object storage, and the cloud-only web_stores look/delivery/
 * payment config.
 */
export const shopAdminRouter = Router();

// Image uploads are a few per session at most; everything else is trivial. Keyed by IP.
const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests — try again in a minute." },
});

shopAdminRouter.use(limiter);
shopAdminRouter.use(requireDevice);

// --- Online orders inbox (POS "Online Orders") ---
/** Newsletter sign-ups from the website, newest first (POS Online Store tab). */
shopAdminRouter.post("/newsletter", async (req, res) => {
  const tenantId = req.syncContext!.tenantId;
  const rows = await withTenantContext(tenantId, (tx) =>
    tx.webNewsletterSubscriber.findMany({ orderBy: { createdAt: "desc" }, take: 2000, select: { email: true, createdAt: true } }),
  );
  res.json(rows.map((r) => ({ email: r.email, createdAt: r.createdAt.toISOString() })));
});

shopAdminRouter.post("/orders", async (req, res) => {
  res.json(await orderService.listOrders(req.syncContext!.tenantId, orderListSchema.parse(req.body)));
});

shopAdminRouter.post("/orders/get", async (req, res) => {
  res.json(await orderService.getOrder(req.syncContext!.tenantId, orderGetSchema.parse(req.body).id));
});

shopAdminRouter.post("/orders/link-sale", async (req, res) => {
  const input = orderLinkSaleSchema.parse(req.body);
  res.json(await orderService.linkOrderSale(req.syncContext!.tenantId, req.syncContext!.deviceId, input));
});

shopAdminRouter.post("/orders/summary", async (req, res) => {
  res.json(await orderService.orderSummary(req.syncContext!.tenantId));
});

shopAdminRouter.post("/orders/status", async (req, res) => {
  const input = orderStatusSchema.parse(req.body);
  res.json(await orderService.setOrderStatus(req.syncContext!.tenantId, req.syncContext!.deviceId, input));
});

shopAdminRouter.post("/orders/payment/add", async (req, res) => {
  const input = orderPaymentAddSchema.parse(req.body);
  res.json(await orderService.addOrderPayment(req.syncContext!.tenantId, req.syncContext!.deviceId, input));
});

// Every online payment attempt in a date range + orders owing refunds (POS Online Payments page).
shopAdminRouter.post("/online-payments/report", async (req, res) => {
  res.json(await getOnlinePaymentsReport(req.syncContext!.tenantId, req.body));
});

shopAdminRouter.post("/orders/refund", async (req, res) => {
  const input = orderRefundSchema.parse(req.body);
  res.json(await orderService.refundOrder(req.syncContext!.tenantId, req.syncContext!.deviceId, input));
});

shopAdminRouter.post("/orders/payment/remove", async (req, res) => {
  const input = orderPaymentRemoveSchema.parse(req.body);
  res.json(await orderService.removeOrderPayment(req.syncContext!.tenantId, req.syncContext!.deviceId, input));
});

shopAdminRouter.post("/orders/items", async (req, res) => {
  const input = orderItemsEditSchema.parse(req.body);
  res.json(await orderService.editOrderItems(req.syncContext!.tenantId, req.syncContext!.deviceId, input));
});

shopAdminRouter.post("/orders/fulfilment", async (req, res) => {
  const input = orderFulfilmentSchema.parse(req.body);
  res.json(await orderService.setOrderFulfilment(req.syncContext!.tenantId, req.syncContext!.deviceId, input));
});

shopAdminRouter.post("/orders/seen", async (req, res) => {
  const input = orderSeenSchema.parse(req.body);
  res.json(await orderService.markOrdersSeen(req.syncContext!.tenantId, input.ids));
});

shopAdminRouter.post("/store", async (req, res) => {
  res.json(await shopOwnerService.getStoreForDevice(req.syncContext!.tenantId));
});

// The store's own Pesapal account for website card / Airtel Money payments (Delivery & Payments).
// The secret is write-only: get returns whether one is saved, never the secret itself.
shopAdminRouter.post("/pesapal/settings/get", async (req, res) => {
  res.json(await getPesapalSettings(req.syncContext!.tenantId));
});

shopAdminRouter.post("/pesapal/settings/save", async (req, res) => {
  res.json(await savePesapalSettings(req.syncContext!.tenantId, req.body?.settings));
});

shopAdminRouter.post("/store/update", async (req, res) => {
  const parsed = storeConfigUpdateSchema.parse(req.body);
  res.json(await shopOwnerService.updateStoreConfig(req.syncContext!.tenantId, parsed));
});

shopAdminRouter.post("/upload", async (req, res) => {
  const parsed = productImageUploadSchema.parse(req.body);
  res.json(await shopOwnerService.uploadImage(req.syncContext!.tenantId, parsed));
});

shopAdminRouter.post("/image/delete", async (req, res) => {
  const parsed = productImageDeleteSchema.parse(req.body);
  res.json(await shopOwnerService.deleteImage(req.syncContext!.tenantId, parsed));
});

// --- Trylist theme (storefront look) ---
shopAdminRouter.post("/theme/update", async (req, res) => {
  const parsed = themeUpdateSchema.parse(req.body);
  res.json(await shopOwnerService.updateTheme(req.syncContext!.tenantId, parsed));
});

shopAdminRouter.post("/theme/upload", async (req, res) => {
  const parsed = themeImageUploadSchema.parse(req.body);
  res.json(await shopOwnerService.uploadThemeAsset(req.syncContext!.tenantId, parsed));
});

// --- Delivery methods (storefront checkout options) ---
shopAdminRouter.post("/delivery", async (req, res) => {
  res.json(await shopOwnerService.listDeliveryMethods(req.syncContext!.tenantId));
});

shopAdminRouter.post("/delivery/create", async (req, res) => {
  const parsed = deliveryMethodCreateSchema.parse(req.body);
  res.json(await shopOwnerService.createDeliveryMethod(req.syncContext!.tenantId, parsed));
});

shopAdminRouter.post("/delivery/update", async (req, res) => {
  const parsed = deliveryMethodUpdateSchema.parse(req.body);
  res.json(await shopOwnerService.updateDeliveryMethod(req.syncContext!.tenantId, parsed));
});

shopAdminRouter.post("/delivery/delete", async (req, res) => {
  const parsed = deliveryMethodDeleteSchema.parse(req.body);
  res.json(await shopOwnerService.deleteDeliveryMethod(req.syncContext!.tenantId, parsed.id));
});

shopAdminRouter.post("/delivery/reorder", async (req, res) => {
  const parsed = deliveryReorderSchema.parse(req.body);
  res.json(await shopOwnerService.reorderDeliveryMethods(req.syncContext!.tenantId, parsed.orderedIds));
});
