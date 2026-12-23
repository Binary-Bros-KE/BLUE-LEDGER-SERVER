import { notifyUnendedShifts } from "../services/shift-service.js";

/** Shifts still open late in the evening (custom profile "shiftTracking") are checked this often. */
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

let running = false;

/** Plain setInterval, same convention as order-reminder-scheduler.ts. */
export async function runShiftSweep(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await notifyUnendedShifts();
  } catch (err) {
    console.error("[shift-scheduler] sweep failed:", err);
  } finally {
    running = false;
  }
}

/** Called once at server boot on the primary copy (see index.ts). */
export function startShiftScheduler(): void {
  setInterval(() => void runShiftSweep(), SWEEP_INTERVAL_MS);
}
