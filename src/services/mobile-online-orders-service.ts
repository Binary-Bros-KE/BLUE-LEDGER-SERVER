import { HttpError } from "../lib/http-error.js";
import { prisma } from "../prisma.js";
import { orderListSchema } from "../schemas/shop.js";
import { getOrder, listOrders } from "./shop-order-service.js";

/**
 * The Owner App's Online Orders screen — read-only: the website's orders with what's paid (online
 * M-Pesa payments included). Moving an order along stays on the POS, which holds and releases the
 * order's stock on its own ledger as it goes.
 */

async function requireOnlineStore(tenantId: string): Promise<void> {
  // web_stores is a registry table (not RLS'd) — bare client, like every other pre-context lookup.
  const store = await prisma.webStore.findUnique({ where: { tenantId }, select: { id: true } });
  if (!store) throw new HttpError(404, "This business doesn't have an online store");
}

export async function listOnlineOrders(tenantId: string, query: unknown) {
  await requireOnlineStore(tenantId);
  return listOrders(tenantId, orderListSchema.parse(query));
}

export async function getOnlineOrder(tenantId: string, id: string) {
  await requireOnlineStore(tenantId);
  return getOrder(tenantId, id);
}
