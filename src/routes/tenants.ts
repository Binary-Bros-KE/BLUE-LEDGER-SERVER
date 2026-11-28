import { Router, type Request } from "express";
import { HttpError } from "../lib/http-error.js";
import { requireAuth, requireSuperAdmin, type AuthenticatedAccount } from "../middleware/auth.js";
import { shopDomainSchema, shopProvisionSchema, shopUpdateSchema } from "../schemas/shop.js";
import * as deviceService from "../services/device-service.js";
import * as dropshipService from "../services/dropship-service.js";
import * as licenseService from "../services/license-service.js";
import * as shopAdminService from "../services/shop-admin-service.js";
import * as subscriptionPaymentService from "../services/subscription-payment-service.js";
import * as subscriptionService from "../services/subscription-service.js";
import * as subscriptionWalletService from "../services/subscription-wallet-service.js";
import { walletAdjustmentSchema } from "../schemas/subscription-payment.js";
import * as tenantService from "../services/tenant-service.js";

export const tenantsRouter = Router();

// Both roles reach this router — MARKETER just gets an outlet-scoped view/create, enforced inside
// tenant-service.ts. PATCH/DELETE additionally require requireSuperAdmin below.
tenantsRouter.use(requireAuth);

/** requireAuth (above) always sets req.account before any handler here runs — this just narrows
 * the type from optional to required so callers don't need a redundant runtime check. */
function requireAccount(req: Request): asserts req is Request & { account: AuthenticatedAccount } {
  if (!req.account) {
    throw new HttpError(401, "Not authenticated");
  }
}

tenantsRouter.get("/", async (req, res) => {
  requireAccount(req);
  const tenants = await tenantService.listTenants(req.account);
  res.json(tenants);
});

tenantsRouter.get("/:id", async (req, res) => {
  requireAccount(req);
  const tenant = await tenantService.getTenant(req.params.id as string, req.account);
  res.json(tenant);
});

tenantsRouter.post("/", async (req, res) => {
  requireAccount(req);
  const tenant = await tenantService.createTenant(req.body, req.account);
  res.status(201).json(tenant);
});

tenantsRouter.patch("/:id", requireSuperAdmin, async (req, res) => {
  const tenant = await tenantService.updateTenant(req.params.id as string, req.body);
  res.json(tenant);
});

tenantsRouter.delete("/:id", requireSuperAdmin, async (req, res) => {
  await tenantService.deleteTenant(req.params.id as string);
  res.status(204).send();
});

// --- Subscription --- SUPER_ADMIN only, same sensitivity as editing the tenant itself.
tenantsRouter.patch("/:id/subscription", requireSuperAdmin, async (req, res) => {
  requireAccount(req);
  const subscription = await subscriptionService.updateSubscription(req.params.id as string, req.body, req.account);
  res.json(subscription);
});

// --- License --- SUPER_ADMIN only.
tenantsRouter.post("/:id/license/suspend", requireSuperAdmin, async (req, res) => {
  const license = await licenseService.suspendLicense(req.params.id as string, req.body);
  res.json(license);
});

tenantsRouter.post("/:id/license/reactivate", requireSuperAdmin, async (req, res) => {
  const license = await licenseService.reactivateLicense(req.params.id as string);
  res.json(license);
});

tenantsRouter.patch("/:id/license", requireSuperAdmin, async (req, res) => {
  const license = await licenseService.updateLicense(req.params.id as string, req.body);
  res.json(license);
});

// --- Devices --- a device is only ever CREATED via /activation/register; renaming its label is
// the one field an admin can edit directly, SUPER_ADMIN only like every other PATCH here.
tenantsRouter.get("/:id/devices", async (req, res) => {
  requireAccount(req);
  const devices = await deviceService.listDevices(req.params.id as string, req.account);
  res.json(devices);
});

tenantsRouter.patch("/:id/devices/:deviceId", requireSuperAdmin, async (req, res) => {
  const device = await deviceService.renameDevice(req.params.id as string, req.params.deviceId as string, req.body);
  res.json(device);
});

// --- Payments --- read follows the same outlet-scoped visibility as the tenant itself; recording
// a payment is SUPER_ADMIN only (a billing-state-changing action, not "create a client").
tenantsRouter.get("/:id/payments", async (req, res) => {
  requireAccount(req);
  const payments = await subscriptionPaymentService.listPayments(req.params.id as string, req.account);
  res.json(payments);
});

// Prepaid balance (subscription-wallet-service.ts): anyone who can see the tenant sees it; only a
// SUPER_ADMIN records a cash/bank top-up or a correction by hand.
tenantsRouter.get("/:id/wallet", async (req, res) => {
  requireAccount(req);
  await tenantService.getTenant(req.params.id as string, req.account);
  res.json(await subscriptionWalletService.getWalletSummary(req.params.id as string));
});

tenantsRouter.post("/:id/wallet", requireSuperAdmin, async (req, res) => {
  requireAccount(req);
  const parsed = walletAdjustmentSchema.parse(req.body);
  res.json(await subscriptionWalletService.adjustWalletAsAdmin(req.params.id as string, parsed, req.account.id));
});

tenantsRouter.post("/:id/payments", requireSuperAdmin, async (req, res) => {
  requireAccount(req);
  const payment = await subscriptionPaymentService.recordPayment(req.params.id as string, req.body, req.account);
  res.status(201).json(payment);
});

// Same visibility as GET /:id/payments above — the computed paid/overdue/due/future calendar,
// not a separate stored resource.
tenantsRouter.get("/:id/payment-schedule", async (req, res) => {
  requireAccount(req);
  const schedule = await subscriptionPaymentService.getPaymentSchedule(req.params.id as string, req.account);
  res.json(schedule);
});

// --- Online Store (e-commerce onboarding — see ECOMMERCE-ARCHITECTURE.md) ---
// Read follows the tenant's own visibility; every mutation is SUPER_ADMIN only, same tier as
// license/subscription edits.
tenantsRouter.get("/:id/shop", async (req, res) => {
  requireAccount(req);
  await tenantService.getTenant(req.params.id as string, req.account); // 404s a MARKETER probing another outlet
  res.json(await shopAdminService.getShopOverview(req.params.id as string));
});

tenantsRouter.post("/:id/shop", requireSuperAdmin, async (req, res) => {
  const parsed = shopProvisionSchema.parse(req.body);
  res.status(201).json(await shopAdminService.provisionStore(req.params.id as string, parsed));
});

tenantsRouter.patch("/:id/shop", requireSuperAdmin, async (req, res) => {
  const parsed = shopUpdateSchema.parse(req.body);
  res.json(await shopAdminService.updateStore(req.params.id as string, parsed));
});

tenantsRouter.post("/:id/shop/domain", requireSuperAdmin, async (req, res) => {
  const parsed = shopDomainSchema.parse(req.body);
  res.json(await shopAdminService.setDomain(req.params.id as string, parsed));
});

tenantsRouter.post("/:id/shop/hosting/sync", requireSuperAdmin, async (req, res) => {
  res.json(await shopAdminService.syncHosting(req.params.id as string));
});

tenantsRouter.post("/:id/shop/domain/verify", requireSuperAdmin, async (req, res) => {
  res.json(await shopAdminService.verifyDomain(req.params.id as string));
});

// --- Dropshipping --- this tenant (the reseller) reflects other tenants' stock. Read follows the
// tenant's own visibility; every mutation is SUPER_ADMIN only, same tier as the Online Store.
tenantsRouter.get("/:id/dropship", async (req, res) => {
  requireAccount(req);
  await tenantService.getTenant(req.params.id as string, req.account); // 404s a MARKETER probing another outlet
  res.json(await dropshipService.getOverview(req.params.id as string));
});

tenantsRouter.post("/:id/dropship/connections", requireSuperAdmin, async (req, res) => {
  res.status(201).json(await dropshipService.createConnection(req.params.id as string, req.body));
});

tenantsRouter.patch("/:id/dropship/connections/:connectionId", requireSuperAdmin, async (req, res) => {
  res.json(await dropshipService.updateConnection(req.params.id as string, req.params.connectionId as string, req.body));
});

tenantsRouter.delete("/:id/dropship/connections/:connectionId", requireSuperAdmin, async (req, res) => {
  res.json(await dropshipService.deleteConnection(req.params.id as string, req.params.connectionId as string));
});

tenantsRouter.get("/:id/dropship/connections/:connectionId/links", async (req, res) => {
  requireAccount(req);
  await tenantService.getTenant(req.params.id as string, req.account);
  res.json(await dropshipService.listLinks(req.params.id as string, req.params.connectionId as string));
});

tenantsRouter.delete("/:id/dropship/connections/:connectionId/links/:linkId", requireSuperAdmin, async (req, res) => {
  await dropshipService.deleteLink(req.params.id as string, req.params.connectionId as string, req.params.linkId as string);
  res.status(204).send();
});

tenantsRouter.get("/:id/dropship/connections/:connectionId/price-preview", requireSuperAdmin, async (req, res) => {
  res.json(await dropshipService.previewPrices(req.params.id as string, req.params.connectionId as string, req.query));
});

tenantsRouter.post("/:id/dropship/connections/:connectionId/resync", requireSuperAdmin, async (req, res) => {
  res.json(await dropshipService.resyncConnection(req.params.id as string, req.params.connectionId as string, req.body));
});

// NOTE: publishing products and setting online price/description/photos is done by the shop owner
// from the desktop POS "Online Store" tab (device-authed /shop-admin/* + synced Product columns),
// NOT here. The dashboard only owns provisioning + the domain/DNS plumbing above.
