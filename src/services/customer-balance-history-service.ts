import type { Prisma } from "@prisma/client";
import { HttpError, NotFoundError } from "../lib/http-error.js";
import { assertMayUseCustomer, type RecordsViewer } from "../lib/own-records.js";
import { rolePermissions } from "../lib/role-defaults.js";
import { withTenantContext } from "../lib/tenant-context.js";

/**
 * A customer's balance history: every invoice (carry-over balances and Customer Order Requests
 * included) adds to what they owe; every payment, and every credit note, takes it away; a refund
 * paid back to them adds it back. Oldest first with the running balance, so the latest line is at the
 * bottom. Only the most recent HISTORY_LIMIT lines are returned; everything before them is folded
 * into the opening balance.
 *
 * Built from the same records as the customer's balance (mobile-customers-service.ts
 * findOutstandingInvoices: completed invoices, cancelled and voided ones left out), so the last
 * running balance is what the customer owes.
 */

const HISTORY_LIMIT = 150;

export type BalanceHistoryEntry = {
  /** "carry_over" | "order" | "invoice" add; "payment" | "credit_note" take away; "refund" adds back. */
  kind: "carry_over" | "order" | "invoice" | "payment" | "credit_note" | "refund";
  at: string;
  title: string;
  /** e.g. "INV-M3-000004", "Cash · QWE123", the invoices a payment went to. */
  detail: string | null;
  /** Signed: positive adds to what they owe, negative reduces it. */
  amountCents: number;
  balanceAfterCents: number;
  /** The invoice to open, when there is one. */
  saleId: string | null;
  orderRequestId: string | null;
  byName: string | null;
};

export type CustomerBalanceHistory = {
  customerId: string;
  customerName: string;
  currency: string;
  /** What they owed before the first line shown (0 when every line is shown). */
  openingBalanceCents: number;
  /** Lines left out at the start because of the limit. */
  olderCount: number;
  entries: BalanceHistoryEntry[];
  balanceCents: number;
};

type Payment = { id?: string; amountCents?: number; receivedAt?: string; receivedByName?: string; paymentMethodName?: string; reference?: string | null };

/** `limit`: how many of the latest lines to return (the Excel statement asks for all of them). */
export async function buildHistory(tx: Prisma.TransactionClient, tenantId: string, customerId: string, limit = HISTORY_LIMIT): Promise<CustomerBalanceHistory> {
  const [customer, tenant] = await Promise.all([
    tx.customer.findUnique({ where: { id: customerId }, select: { id: true, tenantId: true, name: true } }),
    tx.tenant.findUnique({ where: { id: tenantId }, select: { currency: true } }),
  ]);
  if (!customer || customer.tenantId !== tenantId) throw new NotFoundError("Customer not found");

  const sales = await tx.sale.findMany({
    where: { tenantId, customerId, saleStatus: "completed", invoiceNumber: { not: null }, paymentStatus: { not: "cancelled" } },
    select: { id: true, invoiceNumber: true, grandTotalCents: true, completedAt: true, localCreatedAt: true, isBalanceForward: true, payments: true },
  });
  const saleIds = sales.map((sale) => sale.id);
  const [voids, returns, orders] = await Promise.all([
    tx.saleVoid.findMany({ where: { tenantId, status: "approved", saleId: { in: saleIds } }, select: { saleId: true } }),
    tx.saleReturn.findMany({
      where: { tenantId, status: "approved", saleId: { in: saleIds } },
      select: { saleId: true, items: true, creditNoteNumber: true, refundCents: true, approvedAt: true, requestedAt: true },
    }),
    tx.orderRequest.findMany({ where: { tenantId, saleId: { in: saleIds } }, select: { id: true, saleId: true, requestNumber: true } }),
  ]);
  const voided = new Set(voids.map((row) => row.saleId));
  const orderBySale = new Map(orders.map((order) => [order.saleId, order]));
  const live = sales.filter((sale) => !voided.has(sale.id));
  const numberOf = new Map(live.map((sale) => [sale.id, sale.invoiceNumber as string]));

  const entries: Omit<BalanceHistoryEntry, "balanceAfterCents">[] = [];
  // One customer payment split across several invoices (Collect Payment stores "<key>_1", "<key>_2"…)
  // is one line, naming every invoice it paid.
  const paymentGroups = new Map<string, { at: string; amountCents: number; invoices: string[]; method: string | null; reference: string | null; byName: string | null; saleId: string }>();

  for (const sale of live) {
    const order = orderBySale.get(sale.id);
    const at = (sale.completedAt ?? sale.localCreatedAt).toISOString();
    entries.push({
      kind: sale.isBalanceForward ? "carry_over" : order ? "order" : "invoice",
      at,
      title: sale.isBalanceForward ? "Carry-over balance" : order ? `Customer Order Request ${order.requestNumber}` : "Invoice",
      detail: sale.invoiceNumber,
      amountCents: sale.grandTotalCents,
      saleId: sale.id,
      orderRequestId: order?.id ?? null,
      byName: null,
    });
    for (const payment of Array.isArray(sale.payments) ? (sale.payments as Payment[]) : []) {
      const amount = payment.amountCents ?? 0;
      if (amount <= 0 || typeof payment.receivedAt !== "string") continue;
      const key = payment.id?.match(/^(payment_.+)_\d+$/)?.[1] ?? payment.id ?? `${sale.id}:${payment.receivedAt}`;
      const group = paymentGroups.get(key);
      if (group) {
        group.amountCents += amount;
        group.invoices.push(sale.invoiceNumber as string);
      } else {
        paymentGroups.set(key, {
          at: payment.receivedAt,
          amountCents: amount,
          invoices: [sale.invoiceNumber as string],
          method: payment.paymentMethodName ?? null,
          reference: payment.reference ?? null,
          // A payment taken with an order and recorded at approval carries the placeholder "System" name.
          byName: payment.receivedByName && !/^system\b/i.test(payment.receivedByName.trim()) ? payment.receivedByName : null,
          saleId: sale.id,
        });
      }
    }
  }
  for (const group of paymentGroups.values()) {
    entries.push({
      kind: "payment",
      at: group.at,
      title: "Payment received",
      detail: [group.method, group.reference, `to ${group.invoices.join(", ")}`].filter(Boolean).join(" · "),
      amountCents: -group.amountCents,
      saleId: group.invoices.length === 1 ? group.saleId : null,
      orderRequestId: null,
      byName: group.byName,
    });
  }
  for (const credit of returns) {
    if (!numberOf.has(credit.saleId)) continue;
    const value = (Array.isArray(credit.items) ? (credit.items as Array<{ lineTotalCents?: number }>) : []).reduce((sum, item) => sum + (item.lineTotalCents ?? 0), 0);
    const at = (credit.approvedAt ?? credit.requestedAt).toISOString();
    if (value > 0) {
      entries.push({
        kind: "credit_note",
        at,
        title: credit.creditNoteNumber ? `Credit note ${credit.creditNoteNumber}` : "Credit note",
        detail: `on ${numberOf.get(credit.saleId)}`,
        amountCents: -value,
        saleId: credit.saleId,
        orderRequestId: null,
        byName: null,
      });
    }
    // Money handed back: what they had paid beyond what was still owed.
    if ((credit.refundCents ?? 0) > 0) {
      entries.push({ kind: "refund", at, title: "Refund paid", detail: credit.creditNoteNumber, amountCents: credit.refundCents ?? 0, saleId: credit.saleId, orderRequestId: null, byName: null });
    }
  }

  // Oldest first; on the same moment, what was owed comes before what paid it.
  entries.sort((a, b) => a.at.localeCompare(b.at) || b.amountCents - a.amountCents);
  let running = 0;
  const withBalance = entries.map((entry) => ({ ...entry, balanceAfterCents: (running += entry.amountCents) }));
  const shown = Number.isFinite(limit) ? withBalance.slice(-limit) : withBalance;
  const olderCount = withBalance.length - shown.length;
  return {
    customerId: customer.id,
    customerName: customer.name,
    currency: tenant?.currency ?? "KES",
    openingBalanceCents: olderCount > 0 ? (withBalance[olderCount - 1]?.balanceAfterCents ?? 0) : 0,
    olderCount,
    entries: shown,
    balanceCents: running,
  };
}

/** For the phone: the route has already checked the customer is one this person may see. */
export async function getCustomerBalanceHistory(tenantId: string, customerId: string): Promise<CustomerBalanceHistory> {
  return withTenantContext(tenantId, (tx) => buildHistory(tx, tenantId, customerId));
}

/** For a desktop (device credentials plus the signed-in employee): checks Customers → View and the
 * "ownRecordsOnly" rule here. */
export async function getCustomerBalanceHistoryForEmployee(tenantId: string, employeeId: string, customerId: string): Promise<CustomerBalanceHistory> {
  return withTenantContext(tenantId, async (tx) => {
    const employee = await tx.employee.findUnique({ where: { id: employeeId } });
    if (!employee || employee.tenantId !== tenantId || employee.status !== "active") throw new HttpError(403, "This account is no longer active");
    const role = employee.roleId ? await tx.role.findUnique({ where: { id: employee.roleId } }) : null;
    const viewer: RecordsViewer = { employeeId, isSuperAdmin: role?.isSuperAdmin ?? false, permissions: rolePermissions(role?.permissionsJson, role?.roleName) };
    if (!viewer.isSuperAdmin && !(viewer.permissions?.customers?.includes("view") ?? false)) throw new HttpError(403, "You don't have permission to view customers");
    await assertMayUseCustomer(tx, tenantId, viewer, customerId);
    return buildHistory(tx, tenantId, customerId);
  });
}
