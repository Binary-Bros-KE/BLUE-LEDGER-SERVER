import { remindUncompletedOrders } from "../services/order-request-service.js";

/** Delivered Customer Order Requests nobody has completed are checked this often; the reminder itself
 * goes out 18 hours after delivery and then every 24 hours (remindUncompletedOrders). */
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

let running = false;

/** Plain setInterval, same convention as billing-scheduler.ts. */
export async function runOrderReminderSweep(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await remindUncompletedOrders();
  } catch (err) {
    console.error("[order-reminder-scheduler] sweep failed:", err);
  } finally {
    running = false;
  }
}

/** Called once at server boot on the primary copy (see index.ts). */
export function startOrderReminderScheduler(): void {
  setInterval(() => void runOrderReminderSweep(), SWEEP_INTERVAL_MS);
}
