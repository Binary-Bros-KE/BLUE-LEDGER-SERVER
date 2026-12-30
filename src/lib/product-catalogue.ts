import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { withTenantContext } from "./tenant-context.js";

/**
 * The shared product catalogue: what other businesses already typed in, so a new shop fills a product
 * form from a search instead of typing it all (the user's call, 2026-12-30). Every business's active,
 * sellable products are merged by name + unit into product_catalogue (rebuilt every few hours on the
 * primary copy), with the MEDIAN selling and buying price across the shops that sell it. Nothing
 * identifies a shop: no business names or ids, and never any stock. A pick only fills the form; the
 * user checks it and saves it as their own product.
 */

const REBUILD_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SEARCH_LIMIT = 25;

/** Lowercase, punctuation to spaces, single spaces: "Panadol  Extra (10's)" → "panadol extra 10 s". */
export function normaliseCatalogueText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function catalogueKey(name: string, unitOfMeasure: string | null): string {
  return createHash("sha1").update(`${normaliseCatalogueText(name)}|${unitOfMeasure ?? ""}`).digest("hex").slice(0, 24);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The value most shops use (ties: the first seen), ignoring blanks. */
function mostCommon<T>(values: (T | null | undefined)[]): T | null {
  const counts = new Map<T, number>();
  for (const value of values) if (value !== null && value !== undefined && value !== "") counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: T | null = null;
  let bestCount = 0;
  for (const [value, count] of counts) if (count > bestCount) [best, bestCount] = [value, count];
  return best;
}

function firstImage(value: Prisma.JsonValue): { url: string; thumbUrl: string | null } | null {
  const first = Array.isArray(value) ? value[0] : null;
  if (!first || typeof first !== "object" || Array.isArray(first)) return null;
  const { url, thumbUrl } = first as Record<string, unknown>;
  return typeof url === "string" && url ? { url, thumbUrl: typeof thumbUrl === "string" && thumbUrl ? thumbUrl : null } : null;
}

type ShopCopy = {
  businessType: string;
  name: string;
  brand: string | null;
  barcode: string | null;
  categoryName: string | null;
  description: string | null;
  unitOfMeasure: string | null;
  unitConfigJson: Prisma.JsonValue;
  taxType: string;
  pricesTaxInclusive: boolean | null;
  image: { url: string; thumbUrl: string | null } | null;
  sellingPriceCents: number;
  buyingPriceCents: number;
  updatedAt: Date;
};

/** Rebuilds product_catalogue from every business's products. Each business counts once per product. */
export async function rebuildProductCatalogue(): Promise<number> {
  const tenants = await prisma.tenant.findMany({ select: { id: true, businessType: true } });
  const groups = new Map<string, ShopCopy[]>();

  for (const tenant of tenants) {
    const [products, categories] = await withTenantContext(tenant.id, (tx) =>
      Promise.all([
        tx.product.findMany({
          where: { tenantId: tenant.id, status: "active", isRawMaterial: false, sellingPriceCents: { gt: 0 } },
          select: {
            name: true,
            brand: true,
            barcode: true,
            categoryId: true,
            description: true,
            unitOfMeasure: true,
            unitConfigJson: true,
            taxType: true,
            pricesTaxInclusive: true,
            onlineImageUrls: true,
            sellingPriceCents: true,
            buyingPriceCents: true,
            localUpdatedAt: true,
          },
        }),
        tx.category.findMany({ where: { tenantId: tenant.id }, select: { id: true, name: true } }),
      ]),
    );
    const categoryNames = new Map(categories.map((category) => [category.id, category.name]));
    const seen = new Set<string>();
    for (const product of products) {
      const key = catalogueKey(product.name, product.unitOfMeasure);
      if (seen.has(key) || !normaliseCatalogueText(product.name)) continue;
      seen.add(key);
      const copies = groups.get(key) ?? [];
      copies.push({
        businessType: tenant.businessType,
        name: product.name.trim(),
        brand: product.brand?.trim() || null,
        barcode: product.barcode?.trim() || null,
        categoryName: product.categoryId ? (categoryNames.get(product.categoryId) ?? null) : null,
        description: product.description?.trim() || null,
        unitOfMeasure: product.unitOfMeasure,
        unitConfigJson: product.unitConfigJson,
        taxType: product.taxType,
        pricesTaxInclusive: product.pricesTaxInclusive,
        image: firstImage(product.onlineImageUrls),
        sellingPriceCents: product.sellingPriceCents,
        buyingPriceCents: product.buyingPriceCents,
        updatedAt: product.localUpdatedAt,
      });
      groups.set(key, copies);
    }
  }

  const now = new Date();
  const entries: Prisma.ProductCatalogueEntryCreateManyInput[] = [];
  for (const [id, copies] of groups) {
    // Name, units, tax and description from the most recently edited copy; the rest by majority.
    const latest = copies.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
    const brand = mostCommon(copies.map((c) => c.brand));
    const barcode = mostCommon(copies.map((c) => c.barcode));
    entries.push({
      id,
      name: latest.name,
      brand,
      barcode,
      categoryName: mostCommon(copies.map((c) => c.categoryName)),
      description: latest.description,
      unitOfMeasure: latest.unitOfMeasure,
      unitConfigJson: latest.unitConfigJson === null ? Prisma.DbNull : (latest.unitConfigJson as Prisma.InputJsonValue),
      taxType: latest.taxType,
      pricesTaxInclusive: latest.pricesTaxInclusive,
      image: (latest.image ?? copies.find((c) => c.image)?.image ?? Prisma.DbNull) as Prisma.InputJsonValue,
      sellingPriceCents: median(copies.map((c) => c.sellingPriceCents)),
      // A shop that never entered a buying price (0) doesn't pull the typical one down.
      buyingPriceCents: median(copies.map((c) => c.buyingPriceCents).filter((cents) => cents > 0)),
      businessTypes: [...new Set(copies.map((c) => c.businessType))],
      shopCount: copies.length,
      searchText: normaliseCatalogueText([latest.name, brand, barcode].filter(Boolean).join(" ")),
      updatedAt: now,
    });
  }

  await prisma.$transaction(
    async (tx) => {
      await tx.productCatalogueEntry.deleteMany({});
      for (let i = 0; i < entries.length; i += 1000) {
        await tx.productCatalogueEntry.createMany({ data: entries.slice(i, i + 1000) });
      }
    },
    { timeout: 120_000 },
  );
  return entries.length;
}

/** Primary copy only (src/index.ts): once at boot, then every few hours. */
export function startProductCatalogueScheduler(): void {
  const run = () =>
    rebuildProductCatalogue()
      .then((count) => console.log(`[product-catalogue] rebuilt: ${count} products`))
      .catch((err) => console.error("[product-catalogue] rebuild failed:", err instanceof Error ? err.message : err));
  void run();
  setInterval(() => void run(), REBUILD_INTERVAL_MS);
}

export type CatalogueResult = {
  id: string;
  name: string;
  brand: string | null;
  barcode: string | null;
  categoryName: string | null;
  description: string | null;
  unitOfMeasure: string | null;
  unitConfig: Prisma.JsonValue;
  taxType: string;
  pricesTaxInclusive: boolean | null;
  image: { url: string; thumbUrl: string | null } | null;
  sellingPriceCents: number;
  buyingPriceCents: number;
  /** How many businesses sell it — never which. */
  shopCount: number;
  /** Sold by a business of the searcher's own type (listed first). */
  sameType: boolean;
  /** The searcher already has a product by this name. */
  alreadyYours: boolean;
};

/** Every word must match; the searcher's own business type first, then the most widely sold. */
export async function searchProductCatalogue(tenantId: string, query: string): Promise<CatalogueResult[]> {
  const words = normaliseCatalogueText(query).split(" ").filter(Boolean).slice(0, 6);
  if (words.join("").length < 2) return [];
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { businessType: true } });
  const rows = await prisma.productCatalogueEntry.findMany({
    where: { AND: words.map((word) => ({ searchText: { contains: word } })) },
    take: 200,
  });
  const sorted = rows
    .map((row) => ({ row, sameType: row.businessTypes.includes(tenant.businessType) }))
    .sort((a, b) => Number(b.sameType) - Number(a.sameType) || b.row.shopCount - a.row.shopCount || a.row.name.localeCompare(b.row.name))
    .slice(0, SEARCH_LIMIT);

  const ownNames = sorted.length
    ? await withTenantContext(tenantId, (tx) =>
        tx.product.findMany({
          where: { tenantId, OR: sorted.map(({ row }) => ({ name: { equals: row.name, mode: "insensitive" as const } })) },
          select: { name: true },
        }),
      )
    : [];
  const own = new Set(ownNames.map((product) => product.name.toLowerCase()));

  return sorted.map(({ row, sameType }) => ({
    id: row.id,
    name: row.name,
    brand: row.brand,
    barcode: row.barcode,
    categoryName: row.categoryName,
    description: row.description,
    unitOfMeasure: row.unitOfMeasure,
    unitConfig: row.unitConfigJson,
    taxType: row.taxType,
    pricesTaxInclusive: row.pricesTaxInclusive,
    image: row.image as CatalogueResult["image"],
    sellingPriceCents: row.sellingPriceCents,
    buyingPriceCents: row.buyingPriceCents,
    shopCount: row.shopCount,
    sameType,
    alreadyYours: own.has(row.name.toLowerCase()),
  }));
}

/** What a product created from a catalogue pick takes over that the phone form doesn't carry: the
 * brand and the photo, read from the catalogue itself (never from the client). */
export async function catalogueExtras(id: string | null | undefined): Promise<{ brand: string | null; onlineImageUrls: Prisma.InputJsonValue } | null> {
  if (!id) return null;
  const entry = await prisma.productCatalogueEntry.findUnique({ where: { id }, select: { brand: true, image: true } });
  if (!entry) return null;
  return { brand: entry.brand, onlineImageUrls: entry.image ? [entry.image as Prisma.InputJsonValue] : [] };
}
