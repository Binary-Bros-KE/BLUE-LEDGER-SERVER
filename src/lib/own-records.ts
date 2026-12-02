import type { Prisma } from "@prisma/client";
import { hasProfileFeature } from "./custom-profiles.js";
import { HttpError } from "./http-error.js";

/** Whoever is acting: a phone session or an order-request actor (same fields). */
export type RecordsViewer = {
  employeeId: string;
  isSuperAdmin: boolean;
  permissions: Record<string, string[]> | null | undefined;
};

/**
 * Custom profile feature "ownRecordsOnly": someone who can't approve orders (not a Super Admin, no
 * Order Requests → Approve) only sees, changes and uses the customers they created, and only sees
 * the orders they placed (plus the ones they fulfil). Returns the employee id to restrict to, or
 * null when they see everything. Customers created before Customer.createdBy existed have no
 * creator, so only unrestricted people see them.
 */
export function ownRecordsFor(profiles: readonly string[] | null | undefined, viewer: RecordsViewer): string | null {
  if (!hasProfileFeature(profiles, "ownRecordsOnly")) return null;
  if (viewer.isSuperAdmin || (viewer.permissions?.order_requests?.includes("approve") ?? false)) return null;
  return viewer.employeeId;
}

export async function ownRecordsInTx(tx: Prisma.TransactionClient, tenantId: string, viewer: RecordsViewer): Promise<string | null> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  return ownRecordsFor(tenant?.customProfiles, viewer);
}

/** The customers a restricted employee may see: created by them, or handled by them too. */
export function ownCustomersWhere(employeeId: string): Prisma.CustomerWhereInput {
  return { OR: [{ createdBy: employeeId }, { handlerIds: { has: employeeId } }] };
}

/** Refuses a customer this person may not see or use (restricted, and someone else created it). */
export async function assertMayUseCustomer(
  tx: Prisma.TransactionClient,
  tenantId: string,
  viewer: RecordsViewer,
  customerId: string | null | undefined,
): Promise<void> {
  if (!customerId) return;
  const own = await ownRecordsInTx(tx, tenantId, viewer);
  if (!own) return;
  const customer = await tx.customer.findUnique({ where: { id: customerId }, select: { createdBy: true, handlerIds: true } });
  if (customer && customer.createdBy !== own && !customer.handlerIds.includes(own)) {
    throw new HttpError(403, "You can only use your own customers");
  }
}
