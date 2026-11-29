import { test } from "node:test";
import assert from "node:assert/strict";
import { appliedPaymentCents, MPESA_MAX_KES, readPaymentOptions, stkAmountKes } from "../src/lib/web-payments.ts";

test("payment options: pay later stays on unless switched off; M-Pesa only when switched on", () => {
  assert.deepEqual(readPaymentOptions({}), { mpesaOnline: false, payOnDelivery: true });
  assert.deepEqual(readPaymentOptions(null), { mpesaOnline: false, payOnDelivery: true });
  assert.deepEqual(readPaymentOptions([]), { mpesaOnline: false, payOnDelivery: true });
  assert.deepEqual(readPaymentOptions({ mpesaOnline: true }), { mpesaOnline: true, payOnDelivery: true });
  assert.deepEqual(readPaymentOptions({ mpesaOnline: true, payOnDelivery: false }), { mpesaOnline: true, payOnDelivery: false });
  // anything but a real true is off
  assert.equal(readPaymentOptions({ mpesaOnline: "true" }).mpesaOnline, false);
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
