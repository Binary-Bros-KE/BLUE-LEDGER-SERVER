import { hasProfileFeature } from "../lib/custom-profiles.js";
import { formatQuantity, parseUnitConfig } from "../lib/product-units.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";

export type MobileStockMovementType = "purchase" | "sale" | "transfer_in" | "transfer_out" | "return" | "damage" | "adjustment" | "opening_stock";

export type MobileStockMovement = {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  locationId: string;
  locationName: string;
  movementType: MobileStockMovementType;
  quantityChange: number;
  /** quantityChange / balanceAfter in the units people think in ("-1.5 kg", "25 kg"). */
  quantityLabel: string;
  balanceLabel: string | null;
  /** That location's stock right after this movement — null on rows recorded before it was kept. */
  balanceAfter: number | null;
  /** Quantity moved x the product's CURRENT buying price — a live snapshot, not a price frozen at
   * the time of the movement, matching DESKTOP's own mapStockMovementFeedRow exactly. */
  valueCents: number;
  notes: string | null;
  createdAt: string;
  currency: string;
};

/**
 * Every stock movement across every product — the Stock Ledger, ported from DESKTOP's own
 * listAllStockMovements/StockLedgerRoute.tsx. Same recency-cap philosophy as every other Owner App
 * list (200 most recent rows, not real pagination) rather than DESKTOP's year-filterable 300/5000
 * cap — no other Owner App tab has a Year filter either.
 */
export async function listStockMovements(
  tenantId: string,
  locationId: string | null,
  productId: string | null = null,
  viewerIsSuperAdmin = true,
): Promise<MobileStockMovement[]> {
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { currency: true, customProfiles: true } });
  // Custom profile "superAdminPurchaseLedger": what came in from suppliers is the Super Admin's alone.
  const hidePurchases = !viewerIsSuperAdmin && hasProfileFeature(tenant.customProfiles, "superAdminPurchaseLedger");

  return withTenantContext(tenantId, async (tx) => {
    const movements = await tx.stockMovement.findMany({
      where: { tenantId, ...(locationId ? { locationId } : {}), ...(productId ? { productId } : {}), ...(hidePurchases ? { movementType: { not: "purchase" } } : {}) },
      orderBy: { localCreatedAt: "desc" },
      // One product's own history is far shorter than the whole feed — show more of it.
      take: productId ? 1000 : 200,
    });

    const productIds = [...new Set(movements.map((m) => m.productId))];
    const locationIds = [...new Set(movements.map((m) => m.locationId))];
    const [products, locations] = await Promise.all([
      tx.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true, sku: true, buyingPriceCents: true, unitOfMeasure: true, unitConfigJson: true } }),
      tx.location.findMany({ where: { id: { in: locationIds } }, select: { id: true, locationName: true } }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));
    const locationNameById = new Map(locations.map((l) => [l.id, l.locationName]));

    return movements.map((movement) => {
      const product = productById.get(movement.productId);
      const units = parseUnitConfig(product?.unitConfigJson);
      const label = (quantity: number) => (units ? formatQuantity(quantity, product?.unitOfMeasure ?? null, units) : String(quantity));
      return {
        id: movement.id,
        productId: movement.productId,
        productName: product?.name ?? "Unknown product",
        sku: product?.sku ?? "—",
        locationId: movement.locationId,
        locationName: locationNameById.get(movement.locationId) ?? "—",
        movementType: movement.movementType as MobileStockMovementType,
        quantityChange: movement.quantityChange,
        quantityLabel: `${movement.quantityChange > 0 ? "+" : ""}${label(movement.quantityChange)}`,
        balanceLabel: movement.newQuantity === null ? null : label(movement.newQuantity),
        balanceAfter: movement.newQuantity,
        valueCents: Math.round(Math.abs(movement.quantityChange) * (product?.buyingPriceCents ?? 0)),
        notes: movement.notes,
        createdAt: movement.localCreatedAt.toISOString(),
        currency: tenant.currency,
      };
    });
  });
}
