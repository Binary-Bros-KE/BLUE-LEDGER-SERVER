import { isWithholdingPayment } from "./withholding-vat.js";

/** Payment IDs survive sync retries and pulls; only genuinely new ledger entries can alert. */
export type InvoicePaymentEntry = {
  id: string;
  amountCents: number;
  receivedBy: string;
  receivedAt: string;
  receivedByName?: string;
  paymentMethodName?: string;
  reference?: string | null;
};
export type InvoicePaymentNotice = { saleId: string; payment: InvoicePaymentEntry };

/** Old history on first import stays quiet; delayed new collections on existing invoices still alert. */
export function addedInvoicePayments(previous: unknown, next: unknown, now = Date.now()): InvoicePaymentEntry[] {
  const known = new Set((Array.isArray(previous) ? previous : []).map((p) => p?.id));
  const result: InvoicePaymentEntry[] = [];
  for (const payment of Array.isArray(next) ? next : []) {
    if (!payment || typeof payment.id !== "string" || !payment.id || known.has(payment.id)) continue;
    // Withholding VAT is not money received: no "payment received" push for it.
    if (isWithholdingPayment(payment)) continue;
    if (!Number.isSafeInteger(payment.amountCents) || payment.amountCents <= 0 || typeof payment.receivedBy !== "string" || !payment.receivedBy) continue;
    const at = typeof payment.receivedAt === "string" ? Date.parse(payment.receivedAt) : NaN;
    if (!Number.isFinite(at) || !Array.isArray(previous) && now - at > 24 * 60 * 60 * 1000) continue;
    known.add(payment.id);
    result.push(payment as InvoicePaymentEntry);
  }
  return result;
}
