/**
 * Dropshipping price following (DropshipConnection.followPrices): the reseller's prices for a linked
 * product, worked out from the supplier's. Pure — services/dropship-service.ts does the reading and
 * writing.
 */

export type PriceRule = { sellingMarkupBp: number; priceRoundingCents: number };
export type ProductPrices = { buyingPriceCents: number; sellingPriceCents: number; minimumPriceCents: number | null };

/** cents + markup, rounded UP to a multiple of the rounding step (so the margin is never below the
 * markup). BigInt because ceil of a float division can land one step off. */
export function markUp(cents: number, rule: PriceRule): number {
  const num = BigInt(cents) * BigInt(10_000 + rule.sellingMarkupBp);
  const den = 10_000n * BigInt(rule.priceRoundingCents);
  return Number(((num + den - 1n) / den) * BigInt(rule.priceRoundingCents));
}

/**
 * Buying = the supplier's buying price; selling = the supplier's selling + markup; minimum = the
 * supplier's minimum + markup, never above that selling price (0 stays 0 — no minimum). A supplier
 * price of 0 is never copied: that price stays the reseller's own (a free/unpriced item at the
 * supplier must not become one at the reseller).
 */
export function followedPrices(supplier: ProductPrices, own: ProductPrices, rule: PriceRule): ProductPrices {
  const buying = supplier.buyingPriceCents > 0 ? supplier.buyingPriceCents : own.buyingPriceCents;
  if (supplier.sellingPriceCents <= 0) {
    return { buyingPriceCents: buying, sellingPriceCents: own.sellingPriceCents, minimumPriceCents: own.minimumPriceCents };
  }
  const selling = markUp(supplier.sellingPriceCents, rule);
  const supplierMin = supplier.minimumPriceCents ?? 0;
  const minimum = supplierMin > 0 ? Math.min(markUp(supplierMin, rule), selling) : 0;
  return { buyingPriceCents: buying, sellingPriceCents: selling, minimumPriceCents: minimum };
}

/** The supplier's prices + the rule: a link whose stored signature differs is due for re-pricing. */
export function priceSignature(supplier: ProductPrices, rule: PriceRule): string {
  return [supplier.buyingPriceCents, supplier.sellingPriceCents, supplier.minimumPriceCents ?? 0, rule.sellingMarkupBp, rule.priceRoundingCents].join(":");
}
