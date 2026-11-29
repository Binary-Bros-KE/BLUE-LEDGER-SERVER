import { randomUUID } from "node:crypto";
import { open, seal } from "../lib/secret-box.js";
import { z } from "zod";
import { env } from "../env.js";
import { HttpError } from "../lib/http-error.js";
import {
  getAccessToken,
  getTransactionStatus,
  mapPesapalStatus,
  PesapalApiError,
  registerIPN,
  submitOrder,
  type PesapalAccount,
} from "../lib/pesapal-client.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { stkAmountKes } from "../lib/web-payments.js";
import type { ShopContext } from "../middleware/shop-tenant.js";
import { prisma } from "../prisma.js";
import { creditOrder } from "./online-order-payment-service.js";
import { formatOrderNumber, readPayments, type OrderRow } from "./shop-order-service.js";
import { buildStoreUrls } from "./shop-owner-service.js";

/**
 * Storefront orders paid by card / Airtel Money through the STORE'S OWN Pesapal account (online
 * payments phase 4). The shopper is sent to Pesapal's hosted checkout and comes back to their order
 * page; the order is credited only once Pesapal's GetTransactionStatus says COMPLETED — the IPN (and
 * the shopper coming back) only ever trigger that check. Full payment only, like M-Pesa.
 */

type PesapalRow = Awaited<ReturnType<typeof prisma.pesapalOrderPayment.findUniqueOrThrow>>;

/** Where every store account's IPN points (routes/shop-pesapal.ts) — matched by order tracking id. */
export function storeIpnUrl(): string {
  return `${env.SERVER_PUBLIC_URL}/shop-pesapal/ipn`;
}

/** A pending checkout is re-checked with Pesapal at most this often from the order page. */
const POLL_QUERY_INTERVAL_MS = 10_000;
/** The sweep gives up on an abandoned checkout after this long. */
const SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export async function storeAccount(tenantId: string): Promise<PesapalAccount | null> {
  const row = await prisma.webPesapalSettings.findUnique({ where: { tenantId } });
  return row
    ? { consumerKey: row.consumerKey, consumerSecret: open(row.consumerSecret), sandbox: row.environment === "sandbox", ipnId: row.ipnId }
    : null;
}

// --- Settings (the POS's Delivery & Payments page) ------------------------------------------------

export type PesapalSettingsView = {
  configured: boolean;
  environment: "sandbox" | "production";
  consumerKey: string;
  /** the secret is never sent back — only whether one is saved */
  hasSecret: boolean;
};

export async function getPesapalSettings(tenantId: string): Promise<PesapalSettingsView> {
  const row = await prisma.webPesapalSettings.findUnique({ where: { tenantId } });
  return {
    configured: Boolean(row),
    environment: row?.environment === "sandbox" ? "sandbox" : "production",
    consumerKey: row?.consumerKey ?? "",
    hasSecret: Boolean(row?.consumerSecret),
  };
}

export const pesapalSettingsSaveSchema = z.object({
  environment: z.enum(["sandbox", "production"]),
  consumerKey: z.string().trim().min(8, "Enter the consumer key from your Pesapal dashboard").max(200),
  /** blank = keep the saved secret */
  consumerSecret: z.string().trim().max(200).optional(),
});

/** Saves the store's Pesapal account — but only after Pesapal accepts it: the credentials must log in
 * and the IPN must register, so a typo can never leave checkout offering a payment that can't work. */
export async function savePesapalSettings(tenantId: string, input: unknown): Promise<PesapalSettingsView> {
  const parsed = pesapalSettingsSaveSchema.parse(input);
  const existing = await prisma.webPesapalSettings.findUnique({ where: { tenantId } });
  const consumerSecret = parsed.consumerSecret || (existing ? open(existing.consumerSecret) : undefined);
  if (!consumerSecret) throw new HttpError(400, "Enter the consumer secret from your Pesapal dashboard");

  const account: PesapalAccount = { consumerKey: parsed.consumerKey, consumerSecret, sandbox: parsed.environment === "sandbox" };
  let ipnId: string;
  try {
    await getAccessToken(account);
    ipnId = (await registerIPN(storeIpnUrl(), account)).ipn_id;
  } catch (err) {
    const why = err instanceof PesapalApiError ? err.message : "Pesapal couldn't be reached";
    throw new HttpError(400, `Pesapal didn't accept these details (${why}). Check the key, secret and live/sandbox choice.`);
  }

  await prisma.webPesapalSettings.upsert({
    where: { tenantId },
    create: { tenantId, environment: parsed.environment, consumerKey: parsed.consumerKey, consumerSecret: seal(consumerSecret), ipnId },
    update: { environment: parsed.environment, consumerKey: parsed.consumerKey, consumerSecret: seal(consumerSecret), ipnId },
  });
  return getPesapalSettings(tenantId);
}

// --- Pay now (card / Airtel Money) ----------------------------------------------------------------

function isClosed(order: OrderRow): boolean {
  return Boolean(order.linkedSaleId) || order.status === "COMPLETED" || order.status === "CANCELLED";
}

function balanceOf(order: OrderRow): number {
  return Math.max(0, order.totalCents - readPayments(order.paymentsJson).reduce((s, p) => s + p.amountCents, 0));
}

/** Starts a Pesapal checkout for the order's whole balance; returns where to send the shopper. */
export async function payOrderWithPesapal(ctx: ShopContext, order: OrderRow): Promise<{ redirectUrl: string }> {
  const number = formatOrderNumber(order.orderSeq);
  if (isClosed(order)) throw new HttpError(409, `${number} can't be paid online now.`);
  const balance = balanceOf(order);
  if (balance <= 0) throw new HttpError(409, `${number} is already paid.`);
  const account = await storeAccount(ctx.tenantId);
  if (!account) throw new HttpError(409, "Card payments aren't available at this shop right now.");

  const { previewUrl, liveUrl } = buildStoreUrls(ctx.store.subdomain, ctx.store.customDomain, ctx.store.domainStatus);
  const amountKes = stkAmountKes(balance);
  // Unique per attempt (Pesapal refuses a reused id); still says which order it is.
  const merchantReference = `${number}-${randomUUID().slice(0, 8)}`;
  const [first, ...rest] = order.customerName.trim().split(/\s+/);
  const phoneDigits = order.customerPhone.replace(/\D/g, "");

  let result;
  try {
    result = await submitOrder(
      {
        merchantReference,
        amountCents: amountKes * 100,
        currency: order.currency || "KES",
        description: `Order ${number}`,
        callbackUrl: `${liveUrl ?? previewUrl}/order/${order.publicToken}?paid=pesapal`,
        billingAddress: {
          email_address: order.customerEmail ?? undefined,
          phone_number: phoneDigits ? `0${phoneDigits.slice(-9)}` : undefined,
          country_code: "KE",
          first_name: first,
          last_name: rest.join(" ") || undefined,
        },
      },
      account,
    );
  } catch (err) {
    console.error("[online-pesapal] submit failed:", err instanceof Error ? err.message : err);
    throw new HttpError(502, "We couldn't open the card payment page just now. Please try again, or pay with M-Pesa.");
  }

  await prisma.pesapalOrderPayment.create({
    data: {
      tenantId: ctx.tenantId,
      onlineOrderId: order.id,
      orderTrackingId: result.order_tracking_id,
      merchantReference: result.merchant_reference,
      amountCents: amountKes * 100,
    },
  });
  return { redirectUrl: result.redirect_url };
}

// --- Confirming and applying ----------------------------------------------------------------------

/** Asks Pesapal what happened to a checkout and credits the order when it's COMPLETED. Safe to call
 * any number of times (appliedAt is claimed atomically); a failed query just waits for the next call. */
export async function reconcilePesapal(row: PesapalRow, minIntervalMs = POLL_QUERY_INTERVAL_MS): Promise<void> {
  if (row.appliedAt || (row.status !== "pending" && row.status !== "success")) return;
  if (row.lastQueriedAt && Date.now() - row.lastQueriedAt.getTime() < minIntervalMs) return;
  const account = await storeAccount(row.tenantId);
  if (!account) return;

  let status: ReturnType<typeof mapPesapalStatus>;
  let channel: string | null = null;
  let confirmationCode: string | null = null;
  try {
    const result = await getTransactionStatus(row.orderTrackingId, account);
    status = mapPesapalStatus(result.status_code);
    channel = result.payment_method || null;
    confirmationCode = result.confirmation_code || null;
  } catch (err) {
    console.error("[online-pesapal] status query failed, will retry:", err instanceof Error ? err.message : err);
    await prisma.pesapalOrderPayment.update({ where: { id: row.id }, data: { lastQueriedAt: new Date() } });
    return;
  }
  // An abandoned checkout reads as INVALID until the shopper pays — keep it pending (the shopper may
  // still finish on Pesapal's page); only a real result moves it on.
  const next = status === "invalid" ? "pending" : status;
  const updated = await prisma.pesapalOrderPayment.update({
    where: { id: row.id },
    data: { status: next, channel, confirmationCode, lastQueriedAt: new Date() },
  });
  if (next === "success") await applyToOrder(updated);
}

/** The store's "Pesapal" POS payment method — created (and synced to every till) the first time one
 * is needed, so card / Airtel payments land on the sale under their own name. */
async function pesapalMethod(tx: Parameters<Parameters<typeof withTenantContext>[1]>[0], tenantId: string): Promise<{ id: string; name: string }> {
  const found = await tx.paymentMethod.findFirst({ where: { code: "PESAPAL" }, select: { id: true, name: true } });
  if (found) return found;
  const now = new Date();
  return tx.paymentMethod.create({
    data: {
      id: `payment_method_${randomUUID()}`,
      tenantId,
      deviceId: "owner-app",
      name: "Pesapal",
      code: "PESAPAL",
      description: "Card / Airtel Money paid on the website",
      isSystemMethod: false,
      isActive: true,
      requiresReference: true,
      sortOrder: 99,
      localCreatedAt: now,
      localUpdatedAt: now,
    },
    select: { id: true, name: true },
  });
}

function channelLabel(channel: string | null): string {
  if (!channel) return "card / mobile money";
  if (/airtel/i.test(channel)) return "Airtel Money";
  if (/mpesa/i.test(channel)) return "M-Pesa";
  return channel; // "Visa", "MasterCard", …
}

async function applyToOrder(row: PesapalRow): Promise<void> {
  await withTenantContext(row.tenantId, async (tx) => {
    const now = new Date();
    const claimed = await tx.pesapalOrderPayment.updateMany({ where: { id: row.id, appliedAt: null }, data: { appliedAt: now } });
    if (claimed.count === 0) return;
    await creditOrder(tx, row.onlineOrderId, {
      paidKes: Math.round(row.amountCents / 100),
      method: await pesapalMethod(tx, row.tenantId),
      reference: row.confirmationCode ?? row.merchantReference,
      receivedByName: "Website (Pesapal)",
      channel: `Pesapal (online) · ${channelLabel(row.channel)}`,
      note: `Paid online by ${channelLabel(row.channel)}`,
      at: now,
    });
  });
}

/** IPN from Pesapal: re-check that checkout now. */
export async function handleStoreIpn(orderTrackingId: string | undefined): Promise<void> {
  if (!orderTrackingId) return;
  const row = await prisma.pesapalOrderPayment.findUnique({ where: { orderTrackingId } });
  if (row) await reconcilePesapal(row, 0);
}

/** The latest checkout for an order — the order page settles it while the shopper waits. */
export async function latestPesapal(tenantId: string, orderId: string): Promise<PesapalRow | null> {
  return prisma.pesapalOrderPayment.findFirst({ where: { tenantId, onlineOrderId: orderId }, orderBy: { createdAt: "desc" } });
}

/** Every few minutes: checkouts the IPN never settled (shopper paid and closed the tab, IPN lost). */
export async function sweepPesapalPayments(): Promise<number> {
  const now = Date.now();
  const rows = await prisma.pesapalOrderPayment.findMany({
    where: {
      appliedAt: null,
      status: { in: ["pending", "success"] },
      createdAt: { gte: new Date(now - SWEEP_MAX_AGE_MS), lt: new Date(now - 60_000) },
    },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  // Older checkouts are checked less often — an abandoned one shouldn't cost a query a minute all day.
  for (const row of rows) await reconcilePesapal(row, now - row.createdAt.getTime() > 30 * 60_000 ? 15 * 60_000 : 2 * 60_000);
  return rows.length;
}
