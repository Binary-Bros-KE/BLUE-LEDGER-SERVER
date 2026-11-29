/**
 * How a storefront's shoppers can pay (WebStore.paymentOptionsJson). Pure helpers — the services
 * decide what's actually offered (M-Pesa also needs till credentials on the fulfilment location).
 */

export type WebPaymentOptions = {
  /** "Pay now with M-Pesa" — an STK push to the shop's own till at checkout. */
  mpesaOnline: boolean;
  /** "Pay later" — the order arrives unpaid and the shop arranges payment (the original flow). */
  payOnDelivery: boolean;
  /** "Card / Airtel Money" — Pesapal's hosted checkout on the shop's own Pesapal account. */
  pesapal: boolean;
};

export function readPaymentOptions(json: unknown): WebPaymentOptions {
  const o = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  return {
    mpesaOnline: o.mpesaOnline === true,
    // Every store took orders this way before online payment existed, so it stays on unless the
    // owner switched it off.
    payOnDelivery: o.payOnDelivery !== false,
    pesapal: o.pesapal === true,
  };
}

/** Safaricom's per-transaction ceiling for M-Pesa (KES). A bigger balance can't be paid in one push. */
export const MPESA_MAX_KES = 250_000;

/** What an STK push asks for: whole shillings (Safaricom takes no cents), rounded UP so a balance
 * with cents is never left a few cents short of fully paid. */
export function stkAmountKes(balanceCents: number): number {
  return Math.ceil(balanceCents / 100);
}

/** The part of a payment that goes on the order: never more than the balance, so the order's
 * payments always add up to at most its total (what the POS sale requires). */
export function appliedPaymentCents(paidKes: number, balanceCents: number): number {
  return Math.min(paidKes * 100, balanceCents);
}
