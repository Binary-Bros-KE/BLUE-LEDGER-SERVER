/**
 * Double-tap protection for payments. A payment with the same amount, method and reference as one
 * already on the same document within REPEAT_WINDOW_MS is taken to be that one tapped twice (or
 * re-sent after a slow answer), never new money. Two real identical payments a minute apart are
 * rare, and an M-Pesa or bank reference tells them apart.
 *
 * One copy in DESKTOP (src/shared/lib) and SERVER (src/lib); keep them identical.
 */
export const REPEAT_WINDOW_MS = 60_000;

type PaymentLike = {
  paymentMethodId?: string | null;
  amountCents: number;
  reference?: string | null;
  /** ISO time it was received (invoice payments) */
  receivedAt?: string | null;
  /** ISO time it was paid (purchase payments) */
  paidAt?: string | null;
};

export function isRepeatPayment(
  existing: readonly PaymentLike[],
  next: { paymentMethodId?: string | null; amountCents: number; reference?: string | null },
  now: number = Date.now()
): boolean {
  const reference = (next.reference ?? "").trim().toLowerCase();
  return existing.some((payment) => {
    const at = Date.parse(payment.receivedAt ?? payment.paidAt ?? "");
    return (
      Number.isFinite(at) &&
      now - at >= 0 &&
      now - at < REPEAT_WINDOW_MS &&
      payment.amountCents === next.amountCents &&
      (payment.paymentMethodId ?? null) === (next.paymentMethodId ?? null) &&
      (payment.reference ?? "").trim().toLowerCase() === reference
    );
  });
}
