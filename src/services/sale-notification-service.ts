import webpush from "web-push";
import { z } from "zod";
import { env } from "../env.js";
import { HttpError } from "../lib/http-error.js";
import { withTenantContext } from "../lib/tenant-context.js";
import type { MobileSession } from "../middleware/mobile-auth.js";
import { prisma } from "../prisma.js";

/**
 * "New sale" notifications for Super Admins: a web push to every phone or browser that switched them
 * on in the Owner App, whenever a completed sale or invoice reaches the cloud — phone cash sales and
 * invoices as they're made, desktop ones when they first sync. The person who made the sale is never
 * notified of their own. Sending is fire-and-forget after the sale has committed: a push service
 * being slow or down never holds up, or fails, a sale.
 *
 * Phone sales queued offline notify when they reach the cloud, not when they were rung up.
 */

const OWNER_APP_DEVICE_ID = "owner-app";
/** A sale this old when it first reaches the cloud (a new device pushing history, a long-offline
 * till) is back-filled quietly instead of buzzing the owner's phone. */
const NOTIFY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** More new sales than this for one phone in one go (a till coming back online) become one summary. */
const SUMMARY_THRESHOLD = 3;

/** "orders": only Customer Order Request notifications, no new-sale ones (the default the app turns on). */
export type SalePushScope = "all" | "phone" | "orders";

const vapidConfigured = Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
if (vapidConfigured) {
  webpush.setVapidDetails(env.VAPID_SUBJECT ?? env.SERVER_PUBLIC_URL, env.VAPID_PUBLIC_KEY!, env.VAPID_PRIVATE_KEY!);
}

const subscribeSchema = z.object({
  subscription: z.object({
    endpoint: z.string().url().max(1000),
    keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
  }),
  scope: z.enum(["all", "phone", "orders"]).default("all"),
});
const endpointSchema = z.object({ endpoint: z.string().url().max(1000) });

export type SalePushStatus = {
  /** False until the server has VAPID keys — the app then explains notifications aren't available. */
  available: boolean;
  publicKey: string | null;
  /** This browser's own subscription, when the app passed its endpoint. */
  subscribed: boolean;
  scope: SalePushScope;
};

export async function getSalePushStatus(session: MobileSession, endpoint: string | undefined): Promise<SalePushStatus> {
  const row = endpoint ? await prisma.pushSubscription.findUnique({ where: { endpoint } }) : null;
  const mine = row && row.tenantId === session.tenantId && row.employeeId === session.employeeId ? row : null;
  return {
    available: vapidConfigured,
    publicKey: vapidConfigured ? env.VAPID_PUBLIC_KEY! : null,
    subscribed: Boolean(mine),
    scope: mine?.scope === "phone" || mine?.scope === "orders" ? mine.scope : "all",
  };
}

/** Switches this browser on (or changes its scope). An endpoint is one browser install, so it moves
 * to whoever signs in on that phone last. */
export async function saveSalePushSubscription(session: MobileSession, input: unknown, userAgent: string | undefined): Promise<SalePushStatus> {
  if (!vapidConfigured) throw new HttpError(503, "Sale notifications aren't set up on the server yet.");
  const parsed = subscribeSchema.parse(input);
  const { endpoint, keys } = parsed.subscription;
  const data = {
    tenantId: session.tenantId,
    employeeId: session.employeeId,
    p256dh: keys.p256dh,
    auth: keys.auth,
    scope: parsed.scope,
    userAgent: userAgent?.slice(0, 300) ?? null,
  };
  await prisma.pushSubscription.upsert({ where: { endpoint }, create: { endpoint, ...data }, update: data });
  return getSalePushStatus(session, endpoint);
}

export async function removeSalePushSubscription(session: MobileSession, input: unknown): Promise<SalePushStatus> {
  const { endpoint } = endpointSchema.parse(input);
  await prisma.pushSubscription.deleteMany({ where: { endpoint, tenantId: session.tenantId } });
  return getSalePushStatus(session, endpoint);
}

/** The Test button: one notification to this browser only. */
export async function sendTestSalePush(session: MobileSession, input: unknown): Promise<{ sent: boolean }> {
  const { endpoint } = endpointSchema.parse(input);
  const row = await prisma.pushSubscription.findUnique({ where: { endpoint } });
  if (!row || row.tenantId !== session.tenantId || row.employeeId !== session.employeeId) {
    throw new HttpError(404, "Switch notifications on first.");
  }
  const sent = await deliver(row, {
    title: "Notifications are on",
    body: "You'll get one like this whenever something needs you.",
    tag: "test",
    url: "/",
  });
  return { sent };
}

export type PushPayload = { title: string; body: string; tag: string; url: string };

/** Whether this server can send push notifications at all (VAPID keys set) — callers skip working
 * out a notification nobody could receive. */
export function pushConfigured(): boolean {
  return vapidConfigured;
}

/** One notification to every phone/browser these employees switched notifications on for (e.g. a
 * Customer Order Request waiting for them). Call after the change has committed; never throws or
 * waits. Who should receive it is the caller's decision, made from live permissions. */
export function notifyEmployees(tenantId: string, employeeIds: string[], payload: PushPayload): void {
  if (!vapidConfigured || employeeIds.length === 0) return;
  void (async () => {
    const subscriptions = await prisma.pushSubscription.findMany({ where: { tenantId, employeeId: { in: [...new Set(employeeIds)] } } });
    await Promise.all(subscriptions.map((row) => deliver(row, payload)));
  })().catch((err) => {
    console.error("[push] notify failed", err instanceof Error ? err.message : err);
  });
}

/** Sends one push; drops the subscription when the push service says it's gone for good. */
async function deliver(row: { id: string; endpoint: string; p256dh: string; auth: string }, payload: PushPayload): Promise<boolean> {
  try {
    await webpush.sendNotification({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, JSON.stringify(payload), {
      TTL: 24 * 60 * 60,
      urgency: "normal",
    });
    return true;
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) {
      await prisma.pushSubscription.delete({ where: { id: row.id } }).catch(() => {});
    } else {
      console.error("[sale-push] send failed", status ?? "", err instanceof Error ? err.message : err);
    }
    return false;
  }
}

/** Call after the sales have committed. Never throws and never waits — see this file's comment. */
export function notifyNewSales(tenantId: string, saleIds: string[]): void {
  if (!vapidConfigured || saleIds.length === 0) return;
  void sendSaleNotifications(tenantId, saleIds).catch((err) => {
    console.error("[sale-push] notify failed", err instanceof Error ? err.message : err);
  });
}

async function sendSaleNotifications(tenantId: string, saleIds: string[]): Promise<void> {
  const subscriptions = await prisma.pushSubscription.findMany({ where: { tenantId } });
  if (subscriptions.length === 0) return;

  const context = await withTenantContext(tenantId, async (tx) => {
    const sales = await tx.sale.findMany({
      where: { id: { in: saleIds }, saleStatus: "completed", isBalanceForward: false },
      select: {
        id: true,
        deviceId: true,
        employeeId: true,
        customerId: true,
        walkInName: true,
        locationId: true,
        transactionType: true,
        receiptNumber: true,
        invoiceNumber: true,
        grandTotalCents: true,
        items: true,
        completedAt: true,
        localCreatedAt: true,
      },
    });
    const cutoff = Date.now() - NOTIFY_MAX_AGE_MS;
    const fresh = sales.filter((sale) => (sale.completedAt ?? sale.localCreatedAt).getTime() >= cutoff);
    if (fresh.length === 0) return null;

    const subscriberIds = [...new Set(subscriptions.map((row) => row.employeeId))];
    const [tenant, employees, subscribers, locations, customers] = await Promise.all([
      tx.tenant.findUnique({ where: { id: tenantId }, select: { currency: true } }),
      tx.employee.findMany({ where: { id: { in: [...new Set(fresh.map((sale) => sale.employeeId))] } }, select: { id: true, firstName: true, lastName: true } }),
      tx.employee.findMany({ where: { id: { in: subscriberIds }, status: "active" }, select: { id: true, roleId: true } }),
      tx.location.findMany({ where: { id: { in: [...new Set(fresh.map((sale) => sale.locationId))] } }, select: { id: true, locationName: true, displayName: true } }),
      tx.customer.findMany({
        where: { id: { in: fresh.map((sale) => sale.customerId).filter((id): id is string => Boolean(id)) } },
        select: { id: true, name: true },
      }),
    ]);
    // Checked at send time: someone who lost Super Admin, or was deactivated, stops getting them.
    const roleIds = subscribers.map((row) => row.roleId).filter((id): id is string => Boolean(id));
    const superAdminRoles = new Set(
      (await tx.role.findMany({ where: { id: { in: roleIds }, isSuperAdmin: true }, select: { id: true } })).map((row) => row.id),
    );
    const superAdmins = subscribers.filter((row) => row.roleId && superAdminRoles.has(row.roleId));
    return { fresh, currency: tenant?.currency ?? "KES", employees, superAdmins, locations, customers };
  });
  if (!context) return;

  const allowed = new Set(context.superAdmins.map((row) => row.id));
  const employeeName = new Map(context.employees.map((row) => [row.id, `${row.firstName} ${row.lastName}`.trim()]));
  const locationName = new Map(context.locations.map((row) => [row.id, row.displayName || row.locationName]));
  const customerName = new Map(context.customers.map((row) => [row.id, row.name]));
  const money = (cents: number): string =>
    `${context.currency} ${(cents / 100).toLocaleString("en-KE", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

  for (const row of subscriptions) {
    if (!allowed.has(row.employeeId) || row.scope === "orders") continue;
    const sales = context.fresh.filter(
      (sale) => sale.employeeId !== row.employeeId && (row.scope !== "phone" || sale.deviceId === OWNER_APP_DEVICE_ID),
    );
    if (sales.length === 0) continue;

    if (sales.length > SUMMARY_THRESHOLD) {
      const total = sales.reduce((sum, sale) => sum + sale.grandTotalCents, 0);
      const places = [...new Set(sales.map((sale) => locationName.get(sale.locationId) ?? ""))].filter(Boolean);
      await deliver(row, {
        title: `${sales.length} new sales`,
        body: `${money(total)} in total${places.length === 1 ? ` · ${places[0]}` : ""}`,
        tag: `sales-${Date.now()}`,
        url: "/",
      });
      continue;
    }

    for (const sale of sales) {
      const isInvoice = sale.transactionType === "invoice";
      const kind = isInvoice ? "Invoice" : sale.transactionType === "wholesale_sale" ? "Wholesale sale" : "Cash sale";
      const number = isInvoice ? sale.invoiceNumber : sale.receiptNumber;
      const itemCount = Array.isArray(sale.items) ? sale.items.length : 0;
      const who = employeeName.get(sale.employeeId) ?? "Someone";
      const customer = sale.customerId ? customerName.get(sale.customerId) : sale.walkInName;
      const parts = [
        who + (sale.deviceId === OWNER_APP_DEVICE_ID ? " (phone)" : ""),
        customer ?? null,
        `${itemCount} item${itemCount === 1 ? "" : "s"}`,
        locationName.get(sale.locationId) ?? null,
      ].filter(Boolean);
      await deliver(row, {
        title: `${kind} · ${money(sale.grandTotalCents)}`,
        body: `${number ? `${number} · ` : ""}${parts.join(" · ")}`,
        tag: sale.id,
        url: "/",
      });
    }
  }
}
