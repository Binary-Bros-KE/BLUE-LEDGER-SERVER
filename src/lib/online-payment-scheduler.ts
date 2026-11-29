import { sweepOrderPayments } from "../services/online-order-payment-service.js";
import { sweepPesapalPayments } from "../services/online-pesapal-service.js";

/** Storefront order payments whose Safaricom callback never came (or whose confirming query failed)
 * are checked again this often. A shopper still on the order page settles their own sooner. */
const SWEEP_INTERVAL_MS = 60 * 1000;

let running = false;

/** Plain setInterval, same convention as billing-scheduler.ts. With no storefront pushes waiting this
 * is one empty indexed lookup per minute. */
export async function runOnlinePaymentSweep(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await sweepOrderPayments();
    await sweepPesapalPayments();
  } catch (err) {
    console.error("[online-payment-scheduler] sweep failed:", err);
  } finally {
    running = false;
  }
}

/** Called once at server boot (see index.ts). */
export function startOnlinePaymentScheduler(): void {
  setInterval(() => void runOnlinePaymentSweep(), SWEEP_INTERVAL_MS);
}
