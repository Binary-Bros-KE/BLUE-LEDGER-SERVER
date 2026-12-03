/** Read-only prices for documents which omit tax rows. Never use these copies for writes. */
type PriceLine = { quantity: number; unitPriceCents: number; lineTotalCents: number; discountAmountCents?: number };
export function presentLinePrice<T extends PriceLine>(line: T, includeTaxBreakdown = false): T {
  if (includeTaxBreakdown || !Number.isFinite(line.quantity) || line.quantity <= 0) return line;
  const discount = line.discountAmountCents ?? 0;
  const net = Math.round(line.quantity * line.unitPriceCents) - discount;
  if (net <= 0 || !Number.isFinite(line.lineTotalCents)) return line;
  // Scale the discount too, so quantity * displayed price - discount still equals the frozen total.
  const displayedDiscount = Math.round(discount * line.lineTotalCents / net);
  return { ...line, unitPriceCents: (line.lineTotalCents + displayedDiscount) / line.quantity,
    ...(line.discountAmountCents === undefined ? {} : { discountAmountCents: displayedDiscount }) };
}
type PriceDocument = { includeTaxBreakdown: boolean; items: PriceLine[]; grandTotalCents: number; subtotalCents: number; discountAmountCents: number; extraLines?: PriceLine[]; serviceCharges?: { feeCents: number; lineTotalCents: number }[] };
export function presentDocumentPrices<T extends PriceDocument>(doc: T): T {
  if (doc.includeTaxBreakdown !== false) return doc;
  const items = doc.items.map(line => presentLinePrice(line));
  const discountAmountCents = items.reduce((sum, line) => sum + (line.discountAmountCents ?? 0), 0);
  // Document/print subtotals include all displayed extra charges, before discounts.
  return { ...doc, items, discountAmountCents, subtotalCents: doc.grandTotalCents + discountAmountCents,
    ...(doc.extraLines ? { extraLines: doc.extraLines.map(line => presentLinePrice(line)) } : {}),
    ...(doc.serviceCharges ? { serviceCharges: doc.serviceCharges.map(charge => ({ ...charge, feeCents: charge.lineTotalCents })) } : {}) };
}
