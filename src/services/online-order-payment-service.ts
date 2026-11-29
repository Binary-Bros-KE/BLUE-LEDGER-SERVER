import { randomUUID } from "node:crypto";
import { openTill } from "../lib/secret-box.js";
import type { Prisma } from "@prisma/client";
import { HttpError } from "../lib/http-error.js";
import {
  friendlyMessageFor,
  getAccessToken,
  initiateStkPush,
  mapResultCodeToStatus,
  normalizeKenyanMsisdn,
  queryStkStatus,
  type TillCredentials,
} from "../lib/mpesa-client.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { appliedPaymentCents, MPESA_MAX_KES, readPaymentOptions, stkAmountKes } from "../lib/web-payments.js";
import type { ShopContext } from "../middleware/shop-tenant.js";
import { env } from "../env.js";
import { friendlyPesapalMessageFor } from "../lib/pesapal-client.js";
import { latestPesapal, payOrderWithPesapal, reconcilePesapal, storeAccount } from "./online-pesapal-service.js";
import { prisma } from "../prisma.js";
import {
  formatOrderNumber,
  historyWith,
  lockOrder,
  readPayments,
  type OnlineOrderItem,
  type OnlineOrderPayment,
  type OrderRow,
} from "./shop-order-service.js";

/**
 * Storefront orders paid online — Phase 1: M-Pesa STK push to the shop's own till (the same
 * MpesaTillSettings a POS uses at the order's fulfilment location).
 *
 * Trust: Safaricom's STK callback is unsigned, so it never pays an order by itself. An order is only
 * credited once Safaricom's own STK query says the push succeeded (reconcileOrderStk), and the
 * shopper's browser never sees the CheckoutRequestID it could forge a callback with. The amount is
 * always the order's balance from the database, never anything the browser sends.
 *
 * Full payment only: a push always asks for the whole balance.
 */

type MpesaTransactionRow = Awaited<ReturnType<typeof prisma.mpesaTransaction.findUniqueOrThrow>>;

/** A pending push older than this gets actively checked with Safaricom when the shopper polls. */
const POLL_QUERY_AFTER_MS = 20_000;
/** …but never more often than this per push. */
const POLL_QUERY_INTERVAL_MS = 10_000;
/** A new push for the same order waits this long after the last one (the prompt on the phone lasts ~1 min). */
const REPUSH_AFTER_MS = 75_000;
/** At most this many pushes per order per hour — a stranger with the link can't spam the customer. */
const MAX_PUSHES_PER_HOUR = 6;
/** The sweep gives up on a push after this long. */
const SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

async function tillAt(tenantId: string, locationId: string | null): Promise<TillCredentials | null> {
  if (!locationId) return null;
  const row = await withTenantContext(tenantId, (tx) => tx.mpesaTillSettings.findUnique({ where: { locationId } }));
  return row && row.tenantId === tenantId ? openTill(row) : null;
}

/** What checkout offers right now. Pay later is forced on when M-Pesa can't be offered, so a store
 * can never end up with no way to order. */
export async function storePaymentMethods(ctx: ShopContext): Promise<{ mpesa: boolean; card: boolean; payLater: boolean }> {
  const options = readPaymentOptions(ctx.store.paymentOptionsJson);
  const [till, pesapal] = await Promise.all([
    options.mpesaOnline ? tillAt(ctx.tenantId, ctx.store.fulfilmentLocationId) : null,
    options.pesapal ? storeAccount(ctx.tenantId) : null,
  ]);
  const mpesa = till !== null;
  const card = pesapal !== null;
  return { mpesa, card, payLater: options.payOnDelivery || (!mpesa && !card) };
}

/** Pay now by card / Airtel Money: starts the store's Pesapal checkout for the order's balance. */
export async function payOrderWithCard(ctx: ShopContext, token: string): Promise<{ redirectUrl: string }> {
  const order = await findOrderByToken(ctx, token);
  if (!(await storePaymentMethods(ctx)).card) throw new HttpError(409, "Card payments aren't available at this shop right now.");
  return payOrderWithPesapal(ctx, order);
}

function balanceOf(order: OrderRow): number {
  return Math.max(0, order.totalCents - readPayments(order.paymentsJson).reduce((s, p) => s + p.amountCents, 0));
}

function isClosed(order: OrderRow): boolean {
  return Boolean(order.linkedSaleId) || order.status === "COMPLETED" || order.status === "CANCELLED";
}

function maskPhone(msisdn: string): string {
  const d = msisdn.replace(/\D/g, "");
  return d.length >= 9 ? `0${d.slice(-9, -6)} ••• ${d.slice(-3)}` : "•••";
}

async function findOrderByToken(ctx: ShopContext, token: string): Promise<OrderRow> {
  const order = await withTenantContext(ctx.tenantId, (tx) => tx.onlineOrder.findUnique({ where: { publicToken: token } }));
  if (!order || order.tenantId !== ctx.tenantId) throw new HttpError(404, "Order not found");
  return order;
}

async function latestPush(tenantId: string, orderId: string): Promise<MpesaTransactionRow | null> {
  return prisma.mpesaTransaction.findFirst({ where: { tenantId, onlineOrderId: orderId }, orderBy: { createdAt: "desc" } });
}

// --- Pay now -------------------------------------------------------------------------------------

/** Sends the M-Pesa prompt for an order's whole balance to the shopper's phone. */
export async function payOrderWithMpesa(ctx: ShopContext, token: string, phone: string): Promise<{ sent: true; amountCents: number }> {
  const order = await findOrderByToken(ctx, token);
  const number = formatOrderNumber(order.orderSeq);
  if (isClosed(order)) throw new HttpError(409, `${number} is ${order.status === "CANCELLED" ? "cancelled" : "already completed"} — it can't be paid online.`);
  if (balanceOf(order) <= 0) throw new HttpError(409, `${number} is already paid.`);
  if (!(await storePaymentMethods(ctx)).mpesa) throw new HttpError(409, "Paying online isn't available at this shop right now.");
  const locationId = order.fulfilmentLocationId ?? ctx.store.fulfilmentLocationId;
  const credentials = await tillAt(ctx.tenantId, locationId);
  if (!credentials) throw new HttpError(409, "Paying online isn't available for this order — the shop will contact you about payment.");

  const msisdn = normalizeKenyanMsisdn(phone);
  return withTenantContext(
    ctx.tenantId,
    async (tx) => {
      // Locked so two taps on Pay now can't send two prompts.
      const locked = await lockOrder(tx, order.id);
      const balance = balanceOf(locked);
      if (isClosed(locked) || balance <= 0) throw new HttpError(409, `${number} can't be paid now — refresh the page.`);
      const amountKes = stkAmountKes(balance);
      if (amountKes > MPESA_MAX_KES) {
        throw new HttpError(409, `M-Pesa takes up to KES ${MPESA_MAX_KES.toLocaleString("en-KE")} per payment — the shop will contact you about paying this order.`);
      }

      const now = Date.now();
      const recent = await tx.mpesaTransaction.findMany({
        where: { tenantId: ctx.tenantId, onlineOrderId: order.id, createdAt: { gte: new Date(now - 60 * 60 * 1000) } },
        orderBy: { createdAt: "desc" },
        select: { status: true, createdAt: true },
      });
      if (recent.some((r) => r.status === "success")) throw new HttpError(409, `${number} was just paid — refresh the page.`);
      const last = recent[0];
      if (last && last.status === "pending" && now - last.createdAt.getTime() < REPUSH_AFTER_MS) {
        throw new HttpError(409, "We just sent a payment request to your phone — enter your M-Pesa PIN there, or try again in a minute.");
      }
      if (recent.length >= MAX_PUSHES_PER_HOUR) {
        throw new HttpError(429, "Too many payment attempts for this order — please try again later or contact the shop.");
      }

      const accessToken = await getAccessToken(credentials);
      const result = await initiateStkPush({
        credentials,
        accessToken,
        phone: msisdn,
        amountKes,
        callbackUrl: `${env.SERVER_PUBLIC_URL}/mpesa/callback`,
        accountReference: number,
        transactionDesc: `Order ${number}`,
      });
      await tx.mpesaTransaction.create({
        data: {
          tenantId: ctx.tenantId,
          locationId: locationId!,
          merchantRequestId: result.merchantRequestId,
          checkoutRequestId: result.checkoutRequestId,
          phone: msisdn,
          amountCents: amountKes * 100,
          accountReference: number,
          status: "pending",
          initiatedByDeviceId: "storefront",
          onlineOrderId: order.id,
        },
      });
      return { sent: true as const, amountCents: amountKes * 100 };
    },
    { timeoutMs: 30_000 },
  );
}

// --- Confirming and applying ---------------------------------------------------------------------

/**
 * Asks Safaricom what happened to an order's push and, when it succeeded, writes the payment onto the
 * order. Called from the callback, the shopper's polling and the sweep; safe to call any number of
 * times (appliedAt is claimed atomically). A query that fails just leaves it for the next call.
 */
export async function reconcileOrderStk(row: MpesaTransactionRow, minIntervalMs = POLL_QUERY_INTERVAL_MS): Promise<void> {
  if (!row.onlineOrderId || row.appliedAt) return;
  if (row.status !== "pending" && row.status !== "success") return;
  if (row.lastQueriedAt && Date.now() - row.lastQueriedAt.getTime() < minIntervalMs) return;

  const credentials = await tillAt(row.tenantId, row.locationId);
  if (!credentials) return;
  let resultCode: number;
  let resultDescription: string;
  try {
    const accessToken = await getAccessToken(credentials);
    ({ resultCode, resultDescription } = await queryStkStatus({ credentials, accessToken, checkoutRequestId: row.checkoutRequestId }));
  } catch (err) {
    // Includes Safaricom's "still being processed" — try again on the next call.
    console.error("[online-pay] STK query failed, will retry:", err instanceof Error ? err.message : err);
    await prisma.mpesaTransaction.update({ where: { id: row.id }, data: { lastQueriedAt: new Date() } });
    return;
  }

  const status = mapResultCodeToStatus(resultCode);
  const updated = await prisma.mpesaTransaction.update({
    where: { id: row.id },
    data: { status, resultCode, resultDescription, lastQueriedAt: new Date() },
  });
  if (status === "success") await applyToOrder(updated);
}

/**
 * Writes money the customer paid online onto their order (inside the caller's transaction): one
 * payment in the POS SalePayment shape, never more than the balance. Money for an order that can't
 * take it (already paid / already a sale) — or paid after it was cancelled, or above the balance —
 * is noted on the order as refund due, so the shop sees it. Returns the order row it locked.
 */
export async function creditOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
  p: {
    paidKes: number;
    method: { id: string; name: string };
    reference: string | null;
    receivedByName: string;
    /** shown in the order history, e.g. "M-Pesa (online)" */
    channel: string;
    note: string;
    at: Date;
  },
): Promise<OrderRow> {
  const order = await lockOrder(tx, orderId);
  const balance = balanceOf(order);
  const completed = Boolean(order.linkedSaleId) || order.status === "COMPLETED";

  if (!completed && balance > 0) {
    const amountCents = appliedPaymentCents(p.paidKes, balance);
    const extraCents = p.paidKes * 100 - amountCents;
    const notes = [
      p.note,
      order.status === "CANCELLED" ? "after the order was cancelled — refund due" : null,
      extraCents >= 100 ? `KES ${(extraCents / 100).toLocaleString("en-KE")} more than the balance was paid — refund due` : null,
    ].filter(Boolean).join("; ");
    const payment: OnlineOrderPayment = {
      id: `payment_${randomUUID()}`,
      paymentMethodId: p.method.id,
      paymentMethodName: p.method.name,
      amountCents,
      reference: p.reference,
      receivedBy: "online",
      receivedByName: p.receivedByName,
      receivedAt: p.at.toISOString(),
      notes,
    };
    await tx.onlineOrder.update({
      where: { id: order.id },
      data: {
        paymentsJson: [...readPayments(order.paymentsJson), payment] as unknown as Prisma.InputJsonValue,
        historyJson:
          extraCents >= 100
            ? ([
                ...(historyWith(order, { kind: "payment", amountCents, method: p.channel, by: "Customer", receipt: p.reference ?? undefined }, p.at) as unknown[]),
                { at: p.at.toISOString(), kind: "refund_due", amountCents: extraCents, method: `${p.channel} — paid above the balance`, receipt: p.reference ?? undefined },
              ] as unknown as Prisma.InputJsonValue)
            : historyWith(order, { kind: "payment", amountCents, method: p.channel, by: "Customer", receipt: p.reference ?? undefined }, p.at),
      },
    });
  } else {
    await tx.onlineOrder.update({
      where: { id: order.id },
      data: {
        historyJson: historyWith(
          order,
          { kind: "refund_due", amountCents: p.paidKes * 100, method: `${p.channel} — arrived after the order was paid / completed`, by: "Customer", receipt: p.reference ?? undefined },
          p.at,
        ),
      },
    });
  }
  return order;
}

async function applyToOrder(row: MpesaTransactionRow): Promise<void> {
  const orderId = row.onlineOrderId!;
  await withTenantContext(row.tenantId, async (tx) => {
    const now = new Date();
    // Exactly one caller gets to apply it.
    const claimed = await tx.mpesaTransaction.updateMany({ where: { id: row.id, appliedAt: null }, data: { appliedAt: now } });
    if (claimed.count === 0) return;

    const receipt = row.mpesaReceiptNumber;
    const method = await tx.paymentMethod.findFirst({ where: { code: "MPESA" }, orderBy: { isSystemMethod: "desc" }, select: { id: true, name: true } });
    const order = await creditOrder(tx, orderId, {
      paidKes: Math.round(row.amountCents / 100),
      method: method ?? { id: "MPESA", name: "M-Pesa" },
      reference: receipt,
      receivedByName: "Website (M-Pesa)",
      channel: "M-Pesa (online)",
      note: `Paid online from ${maskPhone(row.phone)}`,
      at: now,
    });

    // The code is now spent: no till can claim it for a sale.
    if (receipt) {
      await tx.mpesaPayment.updateMany({
        where: { tenantId: row.tenantId, code: receipt.toUpperCase(), claimedSaleId: null },
        data: { claimedSaleId: `online_order:${order.id}`, claimedAt: now, claimKey: null, reservedAt: null },
      });
    }
  });
}

/** Every minute: pushes for orders that are still unsettled (no callback yet, or a callback whose
 * confirming query failed) get checked with Safaricom. */
export async function sweepOrderPayments(): Promise<number> {
  const now = Date.now();
  const rows = await prisma.mpesaTransaction.findMany({
    where: {
      onlineOrderId: { not: null },
      appliedAt: null,
      status: { in: ["pending", "success"] },
      createdAt: { gte: new Date(now - SWEEP_MAX_AGE_MS), lt: new Date(now - 45_000) },
    },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  for (const row of rows) await reconcileOrderStk(row, 60_000);
  return rows.length;
}

// --- The shopper's order page ----------------------------------------------------------------------

export type PublicOrderView = {
  orderNumber: string;
  status: string;
  createdAt: string;
  customerName: string;
  deliveryType: string;
  deliveryMethodName: string | null;
  items: Pick<OnlineOrderItem, "name" | "qty" | "unitPriceCents" | "lineTotalCents">[];
  subtotalCents: number;
  deliveryFeeCents: number;
  totalCents: number;
  paidCents: number;
  balanceCents: number;
  currency: string;
  /** "mpesa_online" | "to_be_arranged" — what the shopper chose at checkout */
  paymentMethod: string;
  payment: {
    /** paid · pending (prompt on the phone) · failed (last attempt didn't go through) · unpaid */
    state: "paid" | "pending" | "failed" | "unpaid";
    message: string | null;
    /** M-Pesa receipt of the payment that paid it, when known */
    receipt: string | null;
    /** how the latest attempt was made — the order page words "pending" for it */
    via: "mpesa" | "card" | null;
  };
  /** Pay now with M-Pesa is possible for this order right now */
  canPayMpesa: boolean;
  /** Pay now by card / Airtel Money (Pesapal) is possible for this order right now */
  canPayCard: boolean;
};

/** GET /shop/orders/:token — also settles a push whose callback is slow, so the page catches up. */
export async function getPublicOrder(ctx: ShopContext, token: string): Promise<PublicOrderView> {
  let order = await findOrderByToken(ctx, token);
  let [push, checkout] = await Promise.all([latestPush(ctx.tenantId, order.id), latestPesapal(ctx.tenantId, order.id)]);
  const settle: Promise<void>[] = [];
  if (push && !push.appliedAt && (push.status === "success" || (push.status === "pending" && Date.now() - push.createdAt.getTime() > POLL_QUERY_AFTER_MS))) {
    settle.push(reconcileOrderStk(push, push.status === "success" ? 0 : POLL_QUERY_INTERVAL_MS));
  }
  if (checkout && !checkout.appliedAt && (checkout.status === "pending" || checkout.status === "success")) settle.push(reconcilePesapal(checkout));
  if (settle.length) {
    await Promise.all(settle);
    order = await findOrderByToken(ctx, token);
    [push, checkout] = await Promise.all([latestPush(ctx.tenantId, order.id), latestPesapal(ctx.tenantId, order.id)]);
  }
  // The shopper's most recent attempt, whichever way they tried to pay.
  const viaCard = Boolean(checkout && (!push || checkout.createdAt > push.createdAt));
  const attempt = viaCard ? checkout : push;

  const payments = readPayments(order.paymentsJson);
  const paidCents = payments.reduce((s, p) => s + p.amountCents, 0);
  const balanceCents = Math.max(0, order.totalCents - paidCents);
  const state: PublicOrderView["payment"]["state"] =
    balanceCents === 0 && order.totalCents > 0
      ? "paid"
      : attempt?.status === "pending"
        ? "pending"
        : attempt && attempt.status !== "success"
          ? "failed"
          : "unpaid";
  const methods = await storePaymentMethods(ctx);
  const items = (Array.isArray(order.itemsJson) ? order.itemsJson : []) as unknown as OnlineOrderItem[];

  return {
    orderNumber: formatOrderNumber(order.orderSeq),
    status: order.status,
    createdAt: order.createdAt.toISOString(),
    customerName: order.customerName,
    deliveryType: order.deliveryType,
    deliveryMethodName: order.deliveryMethodName,
    items: items.map(({ name, qty, unitPriceCents, lineTotalCents }) => ({ name, qty, unitPriceCents, lineTotalCents })),
    subtotalCents: order.subtotalCents,
    deliveryFeeCents: order.deliveryFeeCents,
    totalCents: order.totalCents,
    paidCents,
    balanceCents,
    currency: order.currency,
    paymentMethod: order.paymentMethod,
    payment: {
      state,
      via: attempt ? (viaCard ? "card" : "mpesa") : null,
      message: state === "failed" && attempt ? (viaCard ? friendlyPesapalMessageFor(attempt.status) : friendlyMessageFor(attempt.status)) : null,
      receipt: [...payments].reverse().find((p) => p.receivedBy === "online")?.reference ?? null,
    },
    canPayMpesa: methods.mpesa && !isClosed(order) && balanceCents > 0 && stkAmountKes(balanceCents) <= MPESA_MAX_KES,
    canPayCard: methods.card && !isClosed(order) && balanceCents > 0,
  };
}
