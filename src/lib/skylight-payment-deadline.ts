import { paymentDeadline } from "./payment-deadline.js";
/** Skylight alone replaces outstanding payment status with a calendar-day countdown. */
export function skylightPaymentDeadline(profiles: readonly string[] | null | undefined, status: string, dueDate: string | null | undefined, balanceCents?: number | null, now?: Date) {
  if (!profiles?.some(code => code === "skylight-custom-001" || code === "skylight-factory-001") || !["unpaid", "partially_paid", "overdue"].includes(status) || (balanceCents != null && balanceCents <= 0)) return null;
  if (!dueDate) return null;
  // This Kenyan custom build must count the same day on the phone, PC and UTC-hosted PDF server.
  const calendar = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit" });
  const date = new Date(dueDate);
  if (!Number.isFinite(date.getTime())) return null;
  const dueDay = /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? dueDate : calendar.format(date);
  return paymentDeadline(dueDay, new Date(calendar.format(now ?? new Date()) + "T12:00:00"));
}
