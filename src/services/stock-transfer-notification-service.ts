import { hasProfileFeature } from "../lib/custom-profiles.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { superAdminEmployees } from "./order-request-service.js";
import { notifyEmployees, pushConfigured } from "./sale-notification-service.js";

/** Long enough for a desktop's own stock movements (pushed in their own batch) to land, so the
 * notification can say where the stock came from. */
const SETTLE_MS = 45_000;

type ReceiptItem = { productId?: string; quantity?: number };

/**
 * Custom profile feature "stockMoveNotifications": every Super Admin gets a push for each Goods
 * Received record — "🚚 STOCK TRANSFERRED · GRN-…: Factory → Westlands · 3 products (120 units)…"
 * when stock left another location, "📦 STOCK RECEIVED" when it arrived from outside. New receipts
 * only: recorded on a phone (mobile-goods-received-service.ts) or first pushed by a desktop
 * (sync-service.ts). Whoever recorded it isn't told about their own. Never throws; runs after commit.
 */
export function notifyStockReceipts(tenantId: string, receiptIds: string[]): void {
  if (receiptIds.length === 0 || !pushConfigured()) return;
  const timer = setTimeout(() => {
    void withTenantContext(tenantId, async (tx) => {
      const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
      if (!hasProfileFeature(tenant?.customProfiles, "stockMoveNotifications")) return;
      const receipts = await tx.stockReceipt.findMany({ where: { id: { in: receiptIds } } });
      if (receipts.length === 0) return;
      const [admins, movements] = await Promise.all([
        superAdminEmployees(tx, tenantId),
        tx.stockMovement.findMany({
          where: { tenantId, referenceType: "stock_receipt", referenceId: { in: receipts.map((r) => r.id) }, quantityChange: { lt: 0 } },
          select: { referenceId: true, locationId: true },
        }),
      ]);
      const locationIds = [...new Set([...receipts.map((r) => r.locationId), ...movements.map((m) => m.locationId)])];
      const productIds = [...new Set(receipts.flatMap((r) => (r.items as ReceiptItem[]).map((item) => item.productId ?? "")))];
      const [locations, products, employees] = await Promise.all([
        tx.location.findMany({ where: { id: { in: locationIds } }, select: { id: true, locationName: true } }),
        tx.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true } }),
        tx.employee.findMany({ where: { id: { in: receipts.map((r) => r.receivedBy) } }, select: { id: true, firstName: true, lastName: true } }),
      ]);
      const locationName = (id: string | null | undefined) => locations.find((l) => l.id === id)?.locationName ?? "another location";

      for (const receipt of receipts) {
        const items = receipt.items as ReceiptItem[];
        const units = items.reduce((sum, item) => sum + (item.quantity ?? 0), 0);
        const names = items.map((item) => products.find((p) => p.id === item.productId)?.name).filter(Boolean) as string[];
        const fromId = movements.find((m) => m.referenceId === receipt.id && m.locationId !== receipt.locationId)?.locationId;
        const who = employees.find((e) => e.id === receipt.receivedBy);
        const byName = who ? `${who.firstName} ${who.lastName}`.trim() : null;
        const what = `${items.length} product${items.length === 1 ? "" : "s"} (${units} unit${units === 1 ? "" : "s"})${names.length ? `: ${names.slice(0, 2).join(", ")}${names.length > 2 ? "…" : ""}` : ""}`;
        notifyEmployees(
          tenantId,
          admins.filter((id) => id !== receipt.receivedBy),
          {
            title: fromId ? `🚚 STOCK TRANSFERRED · ${receipt.receiptNumber}` : `📦 STOCK RECEIVED · ${receipt.receiptNumber}`,
            body: `${fromId ? `${locationName(fromId)} → ` : "Into "}${locationName(receipt.locationId)} · ${what}${byName ? ` · by ${byName}` : ""}`,
            tag: `stock-receipt-${receipt.id}`,
            url: "/?tab=goodsReceived",
          },
        );
      }
    }).catch((err) => console.error("[push] stock receipt notify failed", err instanceof Error ? err.message : err));
  }, SETTLE_MS);
  timer.unref();
}
