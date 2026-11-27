import type { Prisma } from "@prisma/client";

/** "Android TV Stick 128GB" → "android-tv-stick-128gb". Same rule the storefront uses for category
 * URLs (NEXT/storefront lib/slug.ts). */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

export type ProductSlugs = { slugById: Map<string, string>; idBySlug: Map<string, string> };

/**
 * Website URL slug for every published product of the shop (the RLS context of `tx`), built from
 * the product name: /product/android-tv-stick-128gb. Names are unique per shop on the POS, but two
 * can still slugify alike ("TV Box" / "TV-Box"), so the OLDEST product keeps the plain slug and a
 * later one gets "-" + the end of its id — oldest-first keeps an existing URL stable when a
 * look-alike is added later. A name with no letters/digits falls back to the id. Derived on demand,
 * never stored: renaming a product changes its URL, and the storefront 301s the old id-based URLs.
 */
export async function productSlugs(tx: Prisma.TransactionClient): Promise<ProductSlugs> {
  const rows = await tx.product.findMany({
    where: { publishedOnline: true, status: "active" },
    orderBy: [{ localCreatedAt: "asc" }, { id: "asc" }],
    select: { id: true, name: true },
  });
  const slugById = new Map<string, string>();
  const idBySlug = new Map<string, string>();
  for (const row of rows) {
    const base = slugify(row.name);
    let slug = base || row.id;
    if (idBySlug.has(slug)) slug = `${base || "product"}-${row.id.replace(/[^a-z0-9]/gi, "").slice(-6).toLowerCase()}`;
    if (idBySlug.has(slug)) slug = row.id;
    slugById.set(row.id, slug);
    idBySlug.set(slug, row.id);
  }
  return { slugById, idBySlug };
}
