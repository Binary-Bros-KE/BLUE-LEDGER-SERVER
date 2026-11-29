import { Router } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { env } from "../env.js";
import { resolveLiveStore } from "../middleware/shop-tenant.js";
import {
  catalogQuerySchema,
  newsletterSignupSchema,
  shopOrderCreateSchema,
  shopOrderPayMpesaSchema,
  shopOrderTokenSchema,
} from "../schemas/shop.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { createOrder } from "../services/shop-order-service.js";
import { getPublicOrder, payOrderWithCard, payOrderWithMpesa } from "../services/online-order-payment-service.js";
import * as shopService from "../services/shop-service.js";

/**
 * Public storefront API (see ECOMMERCE-ARCHITECTURE.md §6). Consumed by the single multi-tenant
 * NEXT/storefront deployment. Every route resolves the tenant from the request's domain via
 * resolveLiveStore, which also enforces the live "paid + licensed" gate — a tenant whose plan
 * loses featureEcommerce (or whose license lapses) serves 402/403 here on the very next request,
 * nothing scheduled.
 *
 * P0 = read-only catalog. Shopper accounts, cart and orders (/shop/auth/*, /shop/orders) are P1/P2.
 */
export const shopRouter = Router();

/** True when the request carries the storefront's shared key. Hashing both sides first gives equal
 * lengths for timingSafeEqual, so the comparison leaks nothing about the key. */
function isStorefront(req: Request): boolean {
  const sent = req.get("x-storefront-key");
  if (!env.STOREFRONT_API_KEY || !sent) return false;
  const a = createHash("sha256").update(sent).digest();
  const b = createHash("sha256").update(env.STOREFRONT_API_KEY).digest();
  return timingSafeEqual(a, b);
}

// Why limit at all: /shop is public and unauthenticated, and this same server runs POS sync and the
// mobile app for every tenant — a scraper hammering the catalogue must not be able to slow those.
// But real shoppers never call /shop themselves: the storefront calls it for them, from its own
// servers, so a per-IP limit would put ALL shoppers of ALL shops in one bucket. The storefront
// therefore identifies itself (X-Storefront-Key) and is never limited; only direct callers are.
const publicLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  skip: isStorefront,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests — slow down and try again shortly." },
});

shopRouter.use(publicLimiter);
shopRouter.use(resolveLiveStore);

// Placing orders IS worth limiting: each one lands in a real shop's POS inbox, so a bot must not be
// able to flood it. Keyed per SHOPPER: behind the storefront every request shares its IP, so the
// storefront forwards the shopper's own IP — trusted only together with a valid storefront key.
const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) =>
    ipKeyGenerator((isStorefront(req) && req.get("x-shopper-ip")?.trim()) || req.ip || "unknown"),
  message: { error: "Too many orders from this connection — please wait a few minutes and try again." },
});

shopRouter.post("/orders", orderLimiter, async (req, res) => {
  const input = shopOrderCreateSchema.parse(req.body);
  res.status(201).json(await createOrder(req.shopContext!, input));
});

// The shopper's own order page (polled every few seconds while a payment is on their phone) and
// Pay now. Unlocked only by the order's unguessable token. Pay now is limited per shopper like
// orders — each one rings a real phone; the service also caps pushes per order.
const payLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) =>
    ipKeyGenerator((isStorefront(req) && req.get("x-shopper-ip")?.trim()) || req.ip || "unknown"),
  message: { error: "Too many payment attempts — please wait a few minutes and try again." },
});

shopRouter.get("/orders/:token", async (req, res) => {
  const token = shopOrderTokenSchema.parse(req.params.token);
  res.json(await getPublicOrder(req.shopContext!, token));
});

shopRouter.post("/orders/:token/pay/mpesa", payLimiter, async (req, res) => {
  const token = shopOrderTokenSchema.parse(req.params.token);
  const { phone } = shopOrderPayMpesaSchema.parse(req.body);
  res.json(await payOrderWithMpesa(req.shopContext!, token, phone));
});

// Pay now by card / Airtel Money: returns the store's Pesapal checkout page to send the shopper to.
shopRouter.post("/orders/:token/pay/card", payLimiter, async (req, res) => {
  const token = shopOrderTokenSchema.parse(req.params.token);
  res.json(await payOrderWithCard(req.shopContext!, token));
});

// Same per-shopper limit shape as orders — each sign-up is a row in a real shop's list.
shopRouter.post("/newsletter", orderLimiter, async (req, res) => {
  const { email } = newsletterSignupSchema.parse(req.body);
  const tenantId = req.shopContext!.tenantId;
  await withTenantContext(tenantId, (tx) =>
    tx.webNewsletterSubscriber.upsert({ where: { tenantId_email: { tenantId, email } }, create: { tenantId, email }, update: {} }),
  );
  res.status(201).json({ ok: true });
});

shopRouter.get("/store", async (req, res) => {
  res.json(await shopService.getStorePayload(req.shopContext!));
});

shopRouter.get("/catalog", async (req, res) => {
  const query = catalogQuerySchema.parse(req.query);
  res.json(await shopService.listCatalog(req.shopContext!, query));
});

shopRouter.get("/categories", async (req, res) => {
  res.json(await shopService.listCategories(req.shopContext!));
});

shopRouter.get("/delivery", async (req, res) => {
  res.json(await shopService.listDeliveryMethods(req.shopContext!));
});

shopRouter.get("/product/:id", async (req, res) => {
  res.json(await shopService.getProductDetail(req.shopContext!, req.params.id as string));
});
