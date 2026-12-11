/**
 * Purchase credit notes: taking some or all of one product off a purchase after the fact (it was
 * entered by mistake, or goes back to the supplier). One copy in DESKTOP `src/shared/lib` and one in
 * SERVER `src/lib`: keep them identical.
 *
 * Units not received yet go first (they simply never come: no stock, no money); only the rest come
 * off received stock, which is taken back out of the purchase's location. The line keeps its unit
 * value: every amount on it shrinks in proportion to the quantity removed, and a line with nothing
 * left is removed from the purchase. What's owed to the supplier falls by exactly the change in what's
 * payable (received value, plus the shipping fee while anything is received), and a credit is refused
 * when the supplier has already been paid more than would still be owed (that would be a refund).
 */

export type CreditableLine = {
  orderedQuantity: number;
  receivedQuantity: number;
  unitCostCents: number;
  discountAmountCents: number;
  taxAmountCents: number;
  lineTotalCents: number;
};

export type PurchaseLineCredit = {
  /** Units that hadn't arrived: they're just no longer expected. */
  unreceivedQuantity: number;
  /** Units that had arrived: taken back out of stock. */
  receivedQuantity: number;
  /** What the line loses, to take off the purchase's own totals. */
  removed: { subtotalCents: number; discountAmountCents: number; taxAmountCents: number; lineTotalCents: number };
  /** The value of the received units credited: comes off the purchase's received value. */
  receivedValueCents: number;
  /** The line afterwards, or null when nothing is left of it (the line is removed). */
  line: CreditableLine | null;
};

export function planPurchaseLineCredit(line: CreditableLine, quantity: number): PurchaseLineCredit {
  if (!Number.isInteger(quantity) || quantity <= 0) throw new Error("Enter how many units to credit");
  if (quantity > line.orderedQuantity) throw new Error(`Only ${line.orderedQuantity} on this purchase`);
  const outstanding = Math.max(0, line.orderedQuantity - line.receivedQuantity);
  const unreceivedQuantity = Math.min(quantity, outstanding);
  const receivedQuantity = quantity - unreceivedQuantity;
  const share = (cents: number, units: number) => Math.round((cents * units) / line.orderedQuantity);

  const left = line.orderedQuantity - quantity;
  const removed =
    left === 0
      ? {
          subtotalCents: Math.round(line.orderedQuantity * line.unitCostCents),
          discountAmountCents: line.discountAmountCents,
          taxAmountCents: line.taxAmountCents,
          lineTotalCents: line.lineTotalCents
        }
      : {
          subtotalCents: Math.round(quantity * line.unitCostCents),
          discountAmountCents: share(line.discountAmountCents, quantity),
          taxAmountCents: share(line.taxAmountCents, quantity),
          lineTotalCents: share(line.lineTotalCents, quantity)
        };

  return {
    unreceivedQuantity,
    receivedQuantity,
    removed,
    // Same per-unit value receiving added: round(lineTotal × units / ordered).
    receivedValueCents: share(line.lineTotalCents, receivedQuantity),
    line:
      left === 0
        ? null
        : {
            orderedQuantity: left,
            receivedQuantity: line.receivedQuantity - receivedQuantity,
            unitCostCents: line.unitCostCents,
            discountAmountCents: line.discountAmountCents - removed.discountAmountCents,
            taxAmountCents: line.taxAmountCents - removed.taxAmountCents,
            lineTotalCents: line.lineTotalCents - removed.lineTotalCents
          }
  };
}

/** The purchase's received value after a credit. Nothing received left anywhere = exactly 0, so
 * rounding from earlier receiving batches never leaves a cent owed. */
export function receivedValueAfterCredit(receivedValueCents: number, creditedCents: number, unitsStillReceived: number): number {
  return unitsStillReceived <= 0 ? 0 : Math.max(0, receivedValueCents - creditedCents);
}

/** Refused when the supplier was already paid more than the purchase will owe afterwards. */
export function assertCreditNeedsNoRefund(amountPaidCents: number, payableAfterCents: number, formatMoney: (cents: number) => string): void {
  if (amountPaidCents > payableAfterCents) {
    throw new Error(
      `The supplier has already been paid ${formatMoney(amountPaidCents)} on this purchase, and after this credit only ${formatMoney(payableAfterCents)} would be owed. A credit note can't turn into a refund.`
    );
  }
}

/** One credit note on a purchase (purchases.credit_notes / Purchase.creditNotes). */
export type PurchaseCreditNote = {
  id: string;
  /** "<purchase number>-CN<n>", e.g. PO-000123-CN1. */
  number: string;
  purchaseItemId: string;
  productId: string;
  productName: string;
  quantity: number;
  unreceivedQuantity: number;
  receivedQuantity: number;
  /** How much the purchase's total went down by (the line's value removed). */
  lineValueCents: number;
  /** How much less is owed to the supplier now. */
  balanceReductionCents: number;
  reason: string;
  createdBy: string | null;
  createdByName: string;
  createdAt: string;
};

export function nextCreditNoteNumber(purchaseNumber: string, existing: readonly PurchaseCreditNote[]): string {
  return `${purchaseNumber}-CN${existing.length + 1}`;
}

export function parsePurchaseCreditNotes(raw: unknown): PurchaseCreditNote[] {
  const value = typeof raw === "string" ? (() => { try { return JSON.parse(raw) as unknown; } catch { return []; } })() : raw;
  return Array.isArray(value) ? (value as PurchaseCreditNote[]) : [];
}
