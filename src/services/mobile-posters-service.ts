import { z } from "zod";
import { HttpError } from "../lib/http-error.js";
import { productSlugs } from "../lib/product-slugs.js";
import { readWebPricing, shopperPrice } from "../lib/web-pricing.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import { buildStoreUrls } from "./shop-owner-service.js";

/**
 * Owner App "Posters" tab: the website's products to make social posters of. The storefront draws
 * each poster (NEXT/storefront src/app/poster) at <store url>/poster?slug=… — so only products
 * published on the shop's online store have one, shown here at their WEBSITE price (the same one the
 * poster prints). The app builds the image URLs itself from storeUrl + slug. Only for a tenant with
 * the admin "Social posters" toggle (Tenant.postersEnabled).
 */

const posterProductsQuerySchema = z.object({ search: z.string().trim().max(100).optional() });

export type PosterProducts = {
  /** e.g. https://trylistsolutions.co.ke — null when the shop has no online store. */
  storeUrl: string | null;
  products: Array<{ productId: string; name: string; slug: string; priceCents: number; photoUrl: string | null }>;
};

/** Recently changed products first, or name/SKU matches when searching. */
export async function listPosterProducts(tenantId: string, query: unknown): Promise<PosterProducts> {
  const { search } = posterProductsQuerySchema.parse(query);
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { postersEnabled: true } });
  if (!tenant.postersEnabled) throw new HttpError(403, "Social posters aren't enabled for this business");
  // web_stores is a non-RLS routing table — bare client, filtered by tenantId.
  const store = await prisma.webStore.findUnique({
    where: { tenantId },
    select: { subdomain: true, customDomain: true, domainStatus: true, pricingJson: true },
  });
  if (!store) return { storeUrl: null, products: [] };
  const { previewUrl, liveUrl } = buildStoreUrls(store.subdomain, store.customDomain, store.domainStatus);
  const pricing = readWebPricing(store.pricingJson);

  return withTenantContext(tenantId, async (tx) => {
    const [rows, { slugById }] = await Promise.all([
      tx.product.findMany({
        where: {
          publishedOnline: true, isRawMaterial: false,
          status: "active",
          ...(search ? { OR: [{ name: { contains: search, mode: "insensitive" as const } }, { sku: { contains: search, mode: "insensitive" as const } }] } : {}),
        },
        orderBy: search ? [{ name: "asc" as const }] : [{ localUpdatedAt: "desc" as const }],
        take: 40,
        select: { id: true, name: true, sellingPriceCents: true, onlinePriceCents: true, onlineImageUrls: true },
      }),
      productSlugs(tx),
    ]);
    return {
      storeUrl: liveUrl ?? previewUrl,
      products: rows.flatMap((row) => {
        const slug = slugById.get(row.id);
        if (!slug) return [];
        const first: unknown = Array.isArray(row.onlineImageUrls) ? row.onlineImageUrls[0] : null;
        const photo = first && typeof first === "object" ? ((first as { thumbUrl?: unknown; url?: unknown }).thumbUrl ?? (first as { url?: unknown }).url) : null;
        return [{ productId: row.id, name: row.name, slug, priceCents: shopperPrice(row, pricing), photoUrl: typeof photo === "string" ? photo : null }];
      }),
    };
  });
}
