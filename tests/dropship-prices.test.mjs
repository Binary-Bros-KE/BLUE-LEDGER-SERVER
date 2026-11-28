import { test } from "node:test";
import assert from "node:assert/strict";
import { followedPrices, markUp, priceSignature } from "../src/lib/dropship-prices.ts";

const rule = { sellingMarkupBp: 2000, priceRoundingCents: 1000 }; // +20%, round up to KES 10
const kes = (n) => n * 100;
const p = (buy, sell, min = 0) => ({ buyingPriceCents: kes(buy), sellingPriceCents: kes(sell), minimumPriceCents: kes(min) });

test("selling is the supplier's + 20%, rounded UP to the next KES 10", () => {
  assert.equal(markUp(kes(1000), rule), kes(1200));
  assert.equal(markUp(kes(1234), rule), kes(1490)); // 1480.80 -> 1490
  assert.equal(markUp(kes(95), rule), kes(120)); // 114 -> 120
  assert.equal(markUp(kes(250), rule), kes(300)); // exact stays exact
  assert.equal(markUp(kes(1), { sellingMarkupBp: 0, priceRoundingCents: 100 }), kes(1));
});

test("buying copies the supplier's buying price; minimum gets the markup, capped at selling", () => {
  assert.deepEqual(followedPrices(p(800, 1000, 1000), p(1, 1, 1), rule), p(800, 1200, 1200));
  assert.deepEqual(followedPrices(p(800, 1000, 900), p(1, 1, 1), rule), p(800, 1200, 1080));
  assert.deepEqual(followedPrices(p(800, 1000, 0), p(1, 1, 1), rule), p(800, 1200, 0));
});

test("a supplier price of 0 is never copied", () => {
  const own = p(500, 700, 650);
  assert.deepEqual(followedPrices(p(0, 0, 0), own, rule), own);
  assert.deepEqual(followedPrices(p(0, 1000, 0), own, rule), p(500, 1200, 0));
  assert.deepEqual(followedPrices(p(800, 0, 0), own, rule), p(800, 700, 650));
});

test("the signature changes with the supplier's prices and with the rule", () => {
  const base = priceSignature(p(800, 1000, 1000), rule);
  assert.equal(priceSignature(p(800, 1000, 1000), rule), base);
  assert.notEqual(priceSignature(p(800, 1100, 1000), rule), base);
  assert.notEqual(priceSignature(p(800, 1000, 1000), { ...rule, sellingMarkupBp: 2500 }), base);
});
