import type { Prisma } from "@prisma/client";
import { hasProfileFeature } from "./custom-profiles.js";
import { HttpError } from "./http-error.js";

/**
 * Custom profile "creditLimitEnforced": a customer's credit limit is a hard stop. What they owe on
 * unpaid invoices, plus the unpaid part of their orders still waiting for approval, plus what this
 * order / invoice leaves unpaid may not exceed their limit. A customer without a limit (null) is never
 * checked, and money paid up front uses no credit. DESKTOP enforces the same rule on its own invoices
 * (main/services/credit-limit-guard.ts).
 */

export type CreditStanding = {
  enforced: boolean;
  creditLimitCents: number | null;
  /** Unpaid invoices + unpaid orders still waiting for approval. */
  usedCents: number;
  /** null = no limit. Never negative. */
  availableCents: number | null;
};

export async function creditLimitEnforced(tx: Prisma.TransactionClient, tenantId: string): Promise<boolean> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  return hasProfileFeature(tenant?.customProfiles, "creditLimitEnforced");
}

/** What this customer has used of their credit, leaving out one invoice / one order (the one being edited or approved). */
export async function creditStanding(
  tx: Prisma.TransactionClient,
  tenantId: string,
  customerId: string,
  except: { saleId?: string | null; orderRequestId?: string | null } = {},
): Promise<CreditStanding> {
  const [enforced, customer] = await Promise.all([
    creditLimitEnforced(tx, tenantId),
    tx.customer.findUnique({ where: { id: customerId }, select: { tenantId: true, creditLimitCents: true } }),
  ]);
  const creditLimitCents = customer && customer.tenantId === tenantId ? customer.creditLimitCents : null;
  const [invoices, pending] = await Promise.all([
    tx.sale.aggregate({
      where: {
        tenantId,
        customerId,
        invoiceNumber: { not: null },
        paymentStatus: { notIn: ["paid", "cancelled"] },
        ...(except.saleId ? { id: { not: except.saleId } } : {}),
      },
      _sum: { balanceDueCents: true },
    }),
    tx.orderRequest.findMany({
      where: { tenantId, customerId, status: "pending", ...(except.orderRequestId ? { id: { not: except.orderRequestId } } : {}) },
      select: { totalCents: true, payload: true },
    }),
  ]);
  // A pending order paid before delivery is already settled; a pay-later one will be owed.
  const pendingCents = pending
    .filter((row) => (row.payload as { paymentTerms?: { kind?: string } } | null)?.paymentTerms?.kind !== "cash_before_delivery")
    .reduce((sum, row) => sum + row.totalCents, 0);
  const usedCents = Math.max(0, (invoices._sum.balanceDueCents ?? 0) + pendingCents);
  return {
    enforced,
    creditLimitCents,
    usedCents,
    availableCents: creditLimitCents === null ? null : Math.max(0, creditLimitCents - usedCents),
  };
}

function money(currency: string, cents: number): string {
  return `${currency} ${(cents / 100).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;
}

/**
 * Refuses (409) when `addingCents` unpaid would take the customer above their credit limit. `previousCents`
 * is what the document being edited left unpaid before: an edit that doesn't raise it always goes through,
 * so someone already over their limit can still have an order reduced.
 */
export async function assertWithinCreditLimit(
  tx: Prisma.TransactionClient,
  tenantId: string,
  customerId: string,
  addingCents: number,
  options: { exceptSaleId?: string | null; exceptOrderRequestId?: string | null; previousCents?: number } = {},
): Promise<void> {
  if (addingCents <= 0 || addingCents <= (options.previousCents ?? 0)) return;
  if (!(await creditLimitEnforced(tx, tenantId))) return;
  const standing = await creditStanding(tx, tenantId, customerId, { saleId: options.exceptSaleId, orderRequestId: options.exceptOrderRequestId });
  if (standing.creditLimitCents === null || standing.usedCents + addingCents <= standing.creditLimitCents) return;
  const [tenant, customer] = await Promise.all([
    tx.tenant.findUnique({ where: { id: tenantId }, select: { currency: true } }),
    tx.customer.findUnique({ where: { id: customerId }, select: { name: true } }),
  ]);
  const currency = tenant?.currency ?? "KES";
  throw new HttpError(
    409,
    `Credit limit reached: ${customer?.name ?? "this customer"} has a limit of ${money(currency, standing.creditLimitCents)} and already owes ${money(currency, standing.usedCents)}` +
      ` (available ${money(currency, standing.availableCents ?? 0)}). This would add ${money(currency, addingCents)} on credit. Reduce the order, take payment first, or raise the limit.`,
  );
}
