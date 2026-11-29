import { test } from "node:test";
import assert from "node:assert/strict";
import { appliedPaymentCents, MPESA_MAX_KES, readPaymentOptions, stkAmountKes } from "../src/lib/web-payments.ts";
import { markUp } from "../src/lib/web-pricing.ts";

test("payment options: pay later stays on unless switched off; M-Pesa only when switched on", () => {
  assert.deepEqual(readPaymentOptions({}), { mpesaOnline: false, payOnDelivery: true, pesapal: false });
  assert.deepEqual(readPaymentOptions(null), { mpesaOnline: false, payOnDelivery: true, pesapal: false });
  assert.deepEqual(readPaymentOptions([]), { mpesaOnline: false, payOnDelivery: true, pesapal: false });
  assert.deepEqual(readPaymentOptions({ mpesaOnline: true }), { mpesaOnline: true, payOnDelivery: true, pesapal: false });
  assert.deepEqual(readPaymentOptions({ mpesaOnline: true, payOnDelivery: false }), { mpesaOnline: true, payOnDelivery: false, pesapal: false });
  // anything but a real true is off
  assert.equal(readPaymentOptions({ mpesaOnline: "true" }).mpesaOnline, false);
  assert.equal(readPaymentOptions({ pesapal: true }).pesapal, true);
});

test("STK amount is the balance in whole shillings, rounded up", () => {
  assert.equal(stkAmountKes(120000), 1200);
  assert.equal(stkAmountKes(123450), 1235);
  assert.equal(stkAmountKes(1), 1);
  assert.equal(MPESA_MAX_KES, 250000);
});

test("a payment never puts more on the order than its balance", () => {
  assert.equal(appliedPaymentCents(1235, 123450), 123450); // rounded-up cents stay off the order
  assert.equal(appliedPaymentCents(1200, 120000), 120000);
  assert.equal(appliedPaymentCents(1200, 50000), 50000); // balance fell (paid elsewhere meanwhile)
  assert.equal(appliedPaymentCents(500, 120000), 50000);
});

test("website markup: a cheap item never rounds down to free", () => {
  const rule = { markupPercent: 20, roundTo: 50 };
  assert.equal(markUp(800, rule), 1000); // KES 8 -> 9.60 -> KES 10, not 0
  assert.equal(markUp(400, rule), 500); // KES 4 -> 4.80 -> KES 5
  assert.equal(markUp(2100, rule), 5000); // KES 25.20 rounds to the nearest 50 as before
  assert.equal(markUp(100000, rule), 120000); // KES 1,000 -> 1,200
  assert.equal(markUp(0, rule), 0); // no price stays no price
  assert.equal(markUp(800, { markupPercent: 0, roundTo: 1 }), 800);
});
