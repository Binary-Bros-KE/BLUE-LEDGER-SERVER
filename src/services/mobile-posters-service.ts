import { z } from "zod";
import { HttpError } from "../lib/http-error.js";
import { productSlugs } from "../lib/product-slugs.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import { buildStoreUrls } from "./shop-owner-service.js";

/**
 * Owner App "Poster": where each selected product's social poster lives. The storefront draws it
 * (NEXT/storefront src/app/poster) at <store url>/poster?slug=… — so a product needs the shop's
 * online store and to be published there. The app builds the image URLs itself from storeUrl + slug.
 * Only for a tenant with the admin "Social posters" toggle (Tenant.postersEnabled).
 */

const posterLinksQuerySchema = z.object({
  productIds: z
    .string()
    .trim()
    .min(1)
    .transform((v) => [...new Set(v.split(",").map((s) => s.trim()).filter(Boolean))].slice(0, 50)),
});

export type PosterLinks = {
  /** e.g. https://trylistsolutions.co.ke — null when the shop has no online store. */
  storeUrl: string | null;
  items: Array<{
    productId: string;
    name: string;
    /** null = not on the website, so there's no poster to draw. */
    slug: string | null;
    hasPhoto: boolean;
  }>;
};

export async function getPosterLinks(tenantId: string, query: unknown): Promise<PosterLinks> {
  const { productIds } = posterLinksQuerySchema.parse(query);
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { postersEnabled: true } });
  if (!tenant.postersEnabled) throw new HttpError(403, "Social posters aren't enabled for this business");
  // web_stores is a non-RLS routing table — bare client, filtered by tenantId.
  const store = await prisma.webStore.findUnique({ where: { tenantId }, select: { subdomain: true, customDomain: true, domainStatus: true } });
  const { previewUrl, liveUrl } = store ? buildStoreUrls(store.subdomain, store.customDomain, store.domainStatus) : { previewUrl: null, liveUrl: null };

  return withTenantContext(tenantId, async (tx) => {
    const [rows, { slugById }] = await Promise.all([
      tx.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true, onlineImageUrls: true } }),
      productSlugs(tx),
    ]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      storeUrl: store ? (liveUrl ?? previewUrl) : null,
      items: productIds.flatMap((id) => {
        const row = byId.get(id);
        if (!row) return [];
        const photos = Array.isArray(row.onlineImageUrls) ? row.onlineImageUrls : [];
        return [{ productId: id, name: row.name, slug: slugById.get(id) ?? null, hasPhoto: photos.length > 0 }];
      }),
    };
  });
}
