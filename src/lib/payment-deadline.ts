/** Calendar-day payment countdown. Date-only due dates stay local (never shifted by UTC). */
export function paymentDeadline(dueDate: string | null | undefined, now: Date = new Date()): {label: string; overdue: boolean; days: number} | null {
  if (!dueDate) return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueDate);
  const due = dateOnly ? new Date(Number(dateOnly[1]), Number(dateOnly[2])-1, Number(dateOnly[3])) : new Date(dueDate);
  if (!Number.isFinite(due.getTime()) || (dateOnly && (due.getFullYear() !== Number(dateOnly[1]) || due.getMonth() !== Number(dateOnly[2])-1 || due.getDate() !== Number(dateOnly[3])))) return null;
  const days = Math.round((Date.UTC(due.getFullYear(),due.getMonth(),due.getDate()) - Date.UTC(now.getFullYear(),now.getMonth(),now.getDate())) / 86400000);
  const count = Math.abs(days);
  return {days, overdue: days < 0, label: days === 0 ? "Due today" : days > 0 ? "Due in " + count + " day" + (count === 1 ? "" : "s") : count + " day" + (count === 1 ? "" : "s") + " overdue"};
}
