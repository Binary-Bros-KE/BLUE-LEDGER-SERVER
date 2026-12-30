/**
 * Withholding VAT (Kenya): a KRA-appointed withholding agent (government, parastatals, many large
 * companies) keeps 2% of an invoice's value before VAT and pays it to KRA for the seller, who claims
 * it back against VAT with the agent's certificate. Switched on per customer (Customer.withholdsVat,
 * off by default; asked for by ADIA HOME, 2026-12-30). On that customer's first payment on an invoice
 * the 2% is recorded as its own entry in the invoice's payments: it settles that much of the invoice
 * (so balances, statements and histories are right everywhere) but it is NOT money received, so
 * every cash total (Money In, Close Till, Transactions, payment notices) skips it. Revenue keeps it:
 * the sale was worth the full amount. The entry's `reference` is the KRA certificate number.
 *
 * Keep identical: SERVER src/lib, DESKTOP src/shared/lib, APP src/lib.
 */

export const WITHHOLDING_VAT_RATE_PERCENT = 2;
/** Not a real payment method row: marks the entry in a sale's payments list. */
export const WITHHOLDING_VAT_METHOD_ID = "withholding_vat";
export const WITHHOLDING_VAT_METHOD_NAME = "Withholding VAT";

export function isWithholdingPayment(payment: { paymentMethodId?: string | null } | null | undefined): boolean {
  return payment?.paymentMethodId === WITHHOLDING_VAT_METHOD_ID;
}

/** 2% of the value before VAT = the invoice's VAT × 2 / the VAT rate (16% → VAT ÷ 8), so exempt and
 * zero-rated lines never count. Whole cents, never more than what is still owed. */
export function withholdingVatCents(taxAmountCents: number, vatRatePercent: number, balanceDueCents: number): number {
  if (taxAmountCents <= 0 || vatRatePercent <= 0) return 0;
  return Math.max(0, Math.min(balanceDueCents, Math.round((taxAmountCents * WITHHOLDING_VAT_RATE_PERCENT) / vatRatePercent)));
}

/** Withholding is taken once, on the invoice's first payment: none yet means it can still be. */
export function hasWithholding(payments: unknown): boolean {
  return Array.isArray(payments) && payments.some((p) => isWithholdingPayment(p as { paymentMethodId?: string }));
}
