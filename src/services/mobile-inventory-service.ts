import type { Prisma } from "@prisma/client";
import { findDropshipLinks } from "../lib/dropship-links.js";
import { activeSharedVariants, parseVariantConfig, parseVariantOptions, variantLabel, type VariantOption } from "../lib/variants.js";
import { parseUnitConfig, type ProductUnitConfig } from "../lib/product-units.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import { isStorefrontLocationType } from "./mobile-sales-service.js";

export type MobileProductStorefrontStock = { locationId: string; locationName: string; quantity: number };

export type MobileProductListItem = {
  id: string;
  name: string;
  sku: string;
  /** Scanned at Checkout (camera or a hardware scanner) — null when the product has none. */
  barcode: string | null;
  categoryName: string | null;
  /** The product's first website photo (its small thumbnail when there is one) — null when it has
   * none. Shown on the app's product cards. */
  imageUrl: string | null;
  /** Needed for mobile checkout's cart preview — the SAME product-catalog fields DESKTOP's own
   * Checkout screen shows. Never trusted server-side for the actual sale total (mobile-checkout-
   * service.ts always re-fetches the real Product row and recomputes) — display/preview only. */
  sellingPriceCents: number;
  /** Base unit + selling in several units — see lib/product-units.ts. */
  unitOfMeasure: string | null;
  unitConfig: ProductUnitConfig | null;
  taxType: string;
  /** This product's own inclusive/exclusive override, or null to fall back to the tenant default
   * (MobileSessionInfo.pricesTaxInclusive) — same resolveProductTaxConfig contract DESKTOP and
   * mobile-checkout-service.ts already use. Needed client-side so Checkout's cart preview can show
   * the REAL tax-inclusive total instead of a naive pre-tax sum (caught live: a tax-exclusive
   * product's cart showed a total the cashier could never actually collect, since SERVER's real
   * checkout total — computed via this same field — was always higher — 2026-08-25). */
  pricesTaxInclusive: boolean | null;
  /** The floor a cashier's price override/discount can never push this line below — null means no
   * floor. Needed client-side so Checkout's price-override field can warn before submit, matching
   * mobile-checkout-service.ts's own authoritative check. */
  minimumPriceCents: number | null;
  /** Auto-pricing at a quantity threshold — null wholesalePriceCents or a zero/negative
   * wholesaleMinQuantity means this product has no wholesale tier at all. Matches DESKTOP's own
   * cart-pricing.ts computeLinePricing condition exactly. */
  wholesalePriceCents: number | null;
  wholesaleMinQuantity: number;
  reorderLevel: number;
  /** Physical quantity sitting at the tenant's Main Store (distribution center) location, or null
   * if this tenant has no Main Store location at all. Combines what DESKTOP's own Main Store screen
   * calls "unallocated" and "allocated but not yet shipped" — that finer split lives in a SQLite-only
   * table that never syncs to Postgres (not even between two DESKTOP devices), so it can't be
   * reconstructed here. This number is the honest, always-correct total still sitting centrally. */
  mainStoreQuantity: number | null;
  /** Physical quantity actually on hand across every storefront (i.e. every non-Main-Store
   * location) combined — stock that has actually been moved out, not just earmarked. */
  storefrontQuantity: number;
  /** Same total as storefrontQuantity, broken out per storefront — every active storefront-type
   * location for the tenant appears here, even at 0 (mirrors DESKTOP's own StockByLocationRow.tsx,
   * which shows "Storefront B: 0" rather than omitting it). */
  storefrontBreakdown: MobileProductStorefrontStock[];
  totalQuantity: number;
  lowStock: boolean;
  outOfStock: boolean;
  /** Variants (lib/variants.ts) — null when the product has none. The app's picker reads this. */
  variants: MobileProductVariants | null;
  /** "active" | "inactive" (archived) — only ever "active" unless listProducts' includeAll is set. */
  status: string;
  /** False for a non-stock item (e.g. a service) — sellable, never counted or deducted. */
  trackStock: boolean;
  /** Custom profile feature "rawMaterials": bought and stocked, never sold. */
  isRawMaterial: boolean;
  /** Set when this product's stock follows a dropship supplier (lib/dropship-links.ts): manual stock
   * changes are refused and asOf is when that supplier's devices last reached the server. */
  stockSource: { supplierName: string; asOf: string | null } | null;
};

export type MobileProductVariants = {
  mode: "shared" | "separate";
  /** separate stock: the group every sibling shares (the main product's id) */
  groupId: string | null;
  title: string | null;
  options: VariantOption[];
  /** shared stock: the sellable variants (priceCents null = the product's own price) */
  shared: Array<{ key: string; values: Record<string, string>; label: string; priceCents: number | null; sku: string | null; barcode: string | null }>;
  /** separate stock: this product's own option values + label ("XL") */
  values: Record<string, string>;
  label: string | null;
};

/**
 * Every active, stock-tracked product with its current quantity split between the Main Store
 * (distribution center) and storefronts — read from the `inventory` running-balance table (see that
 * Prisma model's own doc comment) rather than summed live from the StockMovement ledger. Grouped by
 * location as well as product so the Main-Store/storefront split falls out of one query, same shape
 * as before. Low/out-of-stock thresholds are IDENTICAL to mobile-metrics-service.ts's own
 * computeStockAlerts (quantity <= 0 = out of stock; 0 < reorderLevel and quantity < reorderLevel =
 * low stock) — one source of truth for what "low stock" means across the whole Owner App.
 */
/** Every ACTIVE product by default — stock-tracked ones and non-stock items (services) alike, since
 * both can be sold (mobile-cart.ts only checks/deducts stock for trackStock products, exactly like
 * DESKTOP). `includeAll` adds archived products too — only the Products tab's management view asks
 * for that. */
/** onlineImageUrls is [{ url, thumbUrl? }] (lib/product-images) — the first one's thumbnail, else its url. */
function firstPhoto(value: Prisma.JsonValue | null): string | null {
  const first = Array.isArray(value) ? value[0] : null;
  if (!first || typeof first !== "object" || Array.isArray(first)) return null;
  const { thumbUrl, url } = first as Record<string, unknown>;
  return typeof thumbUrl === "string" && thumbUrl ? thumbUrl : typeof url === "string" && url ? url : null;
}

/** `seesRawMaterials`: whoever can see Purchases; everyone else never gets a raw material
 * (custom profile feature "rawMaterials"), so sellers can't find one anywhere. */
export async function listProducts(tenantId: string, options: { includeAll?: boolean; seesRawMaterials?: boolean } = {}): Promise<MobileProductListItem[]> {
  return withTenantContext(tenantId, async (tx) => {
    const [products, categories, locations, balances, dropshipLinks] = await Promise.all([
      tx.product.findMany({
        where: {
          tenantId,
          ...(options.includeAll ? {} : { status: "active" }),
          ...(options.seesRawMaterials ? {} : { isRawMaterial: false }),
        },
        select: {
          id: true,
          status: true,
          trackStock: true,
          isRawMaterial: true,
          name: true,
          sku: true,
          barcode: true,
          categoryId: true,
          reorderLevel: true,
          sellingPriceCents: true,
          unitOfMeasure: true,
          unitConfigJson: true,
          taxType: true,
          pricesTaxInclusive: true,
          minimumPriceCents: true,
          wholesalePriceCents: true,
          wholesaleMinQuantity: true,
          variantGroupId: true,
          variantOptionsJson: true,
          variantConfigJson: true,
          onlineImageUrls: true,
        },
        orderBy: { name: "asc" },
      }),
      tx.category.findMany({ where: { tenantId }, select: { id: true, name: true } }),
      tx.location.findMany({ where: { tenantId }, select: { id: true, locationName: true, locationType: true } }),
      tx.inventory.findMany({ where: { tenantId }, select: { productId: true, locationId: true, quantity: true } }),
      findDropshipLinks(tx, tenantId),
    ]);

    const categoryNameById = new Map(categories.map((c) => [c.id, c.name]));
    // separate-stock groups: the options live on the group's main product
    const configById = new Map(products.map((p) => [p.id, parseVariantConfig(p.variantConfigJson)]));
    const missingMainIds = [
      ...new Set(products.map((p) => p.variantGroupId).filter((id): id is string => Boolean(id) && !configById.has(id as string))),
    ];
    if (missingMainIds.length > 0) {
      for (const main of await tx.product.findMany({ where: { id: { in: missingMainIds } }, select: { id: true, variantConfigJson: true } })) {
        configById.set(main.id, parseVariantConfig(main.variantConfigJson));
      }
    }
    const variantsOf = (product: (typeof products)[number]): MobileProductVariants | null => {
      const own = configById.get(product.id) ?? null;
      const shared = activeSharedVariants(own);
      if (own && shared.length > 0) {
        return {
          mode: "shared",
          groupId: null,
          title: own.title,
          options: own.options,
          shared: shared.map((v) => ({
            key: v.key,
            values: v.values,
            label: variantLabel(own.options, v.values),
            priceCents: v.priceCents,
            sku: v.sku,
            barcode: v.barcode,
          })),
          values: {},
          label: null,
        };
      }
      if (product.variantGroupId) {
        const main = configById.get(product.variantGroupId) ?? null;
        const values = parseVariantOptions(product.variantOptionsJson);
        const options = main?.options ?? Object.keys(values).map((name) => ({ name, values: [values[name]!] }));
        return { mode: "separate", groupId: product.variantGroupId, title: main?.title ?? null, options, shared: [], values, label: variantLabel(options, values) || null };
      }
      return null;
    };
    // Mirrors DESKTOP's own findMainStoreLocationRow — only "distribution_center" is actually used at
    // runtime there, even though "warehouse" is reserved in the type options too.
    const mainStoreLocationId = locations.find((l) => l.locationType === "distribution_center")?.id ?? null;
    const storefronts = locations.filter((l) => isStorefrontLocationType(l.locationType));

    // qtyByProductThenLocation: productId -> locationId -> quantity, so both the Main Store figure
    // and each storefront's own figure fall out of the same single balances query.
    const qtyByProductThenLocation = new Map<string, Map<string, number>>();
    for (const row of balances) {
      const byLocation = qtyByProductThenLocation.get(row.productId) ?? new Map<string, number>();
      byLocation.set(row.locationId, row.quantity);
      qtyByProductThenLocation.set(row.productId, byLocation);
    }

    return products.map((product) => {
      const byLocation = qtyByProductThenLocation.get(product.id);
      const mainStoreQuantity = mainStoreLocationId ? (byLocation?.get(mainStoreLocationId) ?? 0) : null;
      const storefrontBreakdown: MobileProductStorefrontStock[] = storefronts.map((location) => ({
        locationId: location.id,
        locationName: location.locationName,
        quantity: byLocation?.get(location.id) ?? 0,
      }));
      const storefrontQuantity = storefrontBreakdown.reduce((sum, entry) => sum + entry.quantity, 0);
      const totalQuantity = (mainStoreQuantity ?? 0) + storefrontQuantity;
      const dropshipLink = dropshipLinks.get(product.id);

      return {
        id: product.id,
        name: product.name,
        sku: product.sku,
        barcode: product.barcode,
        categoryName: product.categoryId ? (categoryNameById.get(product.categoryId) ?? null) : null,
        imageUrl: firstPhoto(product.onlineImageUrls),
        sellingPriceCents: product.sellingPriceCents,
        unitOfMeasure: product.unitOfMeasure,
        unitConfig: parseUnitConfig(product.unitConfigJson),
        taxType: product.taxType,
        pricesTaxInclusive: product.pricesTaxInclusive,
        minimumPriceCents: product.minimumPriceCents,
        wholesalePriceCents: product.wholesalePriceCents,
        wholesaleMinQuantity: product.wholesaleMinQuantity,
        reorderLevel: product.reorderLevel,
        mainStoreQuantity,
        storefrontQuantity,
        storefrontBreakdown,
        totalQuantity,
        lowStock: product.trackStock && totalQuantity > 0 && product.reorderLevel > 0 && totalQuantity < product.reorderLevel,
        outOfStock: product.trackStock && totalQuantity <= 0,
        variants: variantsOf(product),
        status: product.status,
        trackStock: product.trackStock,
        isRawMaterial: product.isRawMaterial,
        stockSource: dropshipLink ? { supplierName: dropshipLink.supplierName, asOf: dropshipLink.asOf?.toISOString() ?? null } : null,
      };
    });
  });
}
