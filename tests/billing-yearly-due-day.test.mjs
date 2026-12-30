import { test } from "node:test";
import assert from "node:assert/strict";
import { computePaymentSchedule, computeTrueNextDueDate, resolveBillingAnchorDate, yearlyDueDayOf } from "../src/lib/billing-periods.ts";

const local = (y, m, d, h = 0) => new Date(y, m - 1, d, h);
const statusOf = (schedule, key) => schedule.find((p) => p.key === key)?.status;

test("a 1 January tenant behaves as before", () => {
  const due = local(2027, 1, 1);
  const anchor = resolveBillingAnchorDate(local(2026, 8, 28), local(2026, 12, 1), due);
  const schedule = computePaymentSchedule(anchor, "YEARLY", new Set(), local(2026, 12, 30), yearlyDueDayOf(due));
  assert.equal(schedule[0].key, "2027");
  assert.equal(statusOf(schedule, "2027"), "future");
  assert.equal(statusOf(computePaymentSchedule(anchor, "YEARLY", new Set(), local(2027, 1, 2), yearlyDueDayOf(due)), "2027"), "due");
  assert.deepEqual(computeTrueNextDueDate(anchor, "YEARLY", new Set(["2027"]), local(2027, 1, 2), yearlyDueDayOf(due)), local(2028, 1, 1));
});

test("an anniversary tenant (31 July) owes nothing until its own due date", () => {
  const due = local(2027, 7, 31);
  const anchor = resolveBillingAnchorDate(local(2026, 7, 31), null, due);
  const day = yearlyDueDayOf(due);
  assert.equal(statusOf(computePaymentSchedule(anchor, "YEARLY", new Set(), local(2027, 3, 1), day), "2027"), "future");
  assert.equal(statusOf(computePaymentSchedule(anchor, "YEARLY", new Set(), local(2027, 8, 2), day), "2027"), "due");
  assert.equal(statusOf(computePaymentSchedule(anchor, "YEARLY", new Set(), local(2028, 8, 2), day), "2027"), "overdue");
  // Paying 2027 moves the due date to the next 31 July, not to 1 January.
  assert.deepEqual(computeTrueNextDueDate(anchor, "YEARLY", new Set(["2027"]), local(2027, 8, 2), day), local(2028, 7, 31));
  assert.deepEqual(computeTrueNextDueDate(anchor, "YEARLY", new Set(), local(2027, 3, 1), day), due);
});

test("a due date stored as 23:00 UTC the day before still reads as its local day", () => {
  assert.deepEqual(yearlyDueDayOf(local(2027, 1, 1)), { month: 0, day: 1, year: 2027 });
});

test("a due date set earlier than the trial is itself the first period", () => {
  // RAPTA: trial to 31 Dec 2026, next due date 31 Dec 2026.
  const due = local(2026, 12, 31, 1);
  const anchor = resolveBillingAnchorDate(local(2026, 8, 13), local(2026, 12, 31), due);
  const schedule = computePaymentSchedule(anchor, "YEARLY", new Set(), local(2027, 1, 2), yearlyDueDayOf(due));
  assert.equal(schedule[0].key, "2026");
  assert.equal(schedule[0].status, "due");
});
