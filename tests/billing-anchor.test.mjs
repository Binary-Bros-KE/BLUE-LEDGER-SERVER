import { test } from "node:test";
import assert from "node:assert/strict";
import { computePaymentSchedule, resolveBillingAnchorDate } from "../src/lib/billing-periods.ts";

const d = (iso) => new Date(iso);
const owed = (anchor, now) =>
  computePaymentSchedule(anchor, "MONTHLY", new Set(), now)
    .filter((p) => p.status === "due" || p.status === "overdue")
    .map((p) => p.key);

test("the trial still anchors billing when there's no earlier due date", () => {
  assert.deepEqual(resolveBillingAnchorDate(d("2026-09-05"), d("2026-12-31")), d("2027-01-01"));
  assert.deepEqual(resolveBillingAnchorDate(d("2026-09-05"), d("2026-12-31"), d("2027-01-01")), d("2027-01-01"));
});

test("billing never starts later than a hand-set earlier due date", () => {
  // Trylist: trial to 31 Dec, but an admin set the next due date to 25 Nov — November is owed now.
  const anchor = resolveBillingAnchorDate(d("2026-09-05"), d("2026-12-31"), d("2026-11-25"));
  assert.deepEqual(anchor, d("2026-11-25"));
  assert.deepEqual(owed(anchor, d("2026-11-26T12:00:00")), ["2026-11"]);
});

test("a normal due date (first of the anchor's month or later) changes nothing", () => {
  const plain = resolveBillingAnchorDate(d("2026-07-15"), null);
  assert.deepEqual(owed(resolveBillingAnchorDate(d("2026-07-15"), null, d("2026-07-01")), d("2026-09-10")), owed(plain, d("2026-09-10")));
  assert.deepEqual(resolveBillingAnchorDate(d("2026-07-15"), null, d("2026-08-01")), plain);
});
