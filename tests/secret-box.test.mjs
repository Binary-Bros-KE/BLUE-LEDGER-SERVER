import { test } from "node:test";
import assert from "node:assert/strict";

process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret-123";
const { isSealed, open, seal, openTill, sealTill } = await import("../src/lib/secret-box.ts");

test("sealed credentials round-trip and never contain the plain value", () => {
  const sealed = seal("osGQ364R49cXKeOYSpaOnT++rHs=");
  assert.ok(isSealed(sealed));
  assert.ok(!sealed.includes("osGQ364R49"));
  assert.equal(open(sealed), "osGQ364R49cXKeOYSpaOnT++rHs=");
  assert.notEqual(seal("same"), seal("same")); // fresh IV every time
});

test("plain (not yet sealed) values read as-is; sealing is idempotent", () => {
  assert.equal(open("plain-old-secret"), "plain-old-secret");
  const once = seal("x1");
  assert.equal(seal(once), once);
  assert.equal(seal(""), "");
});

test("till helpers seal and open the three secret fields only", () => {
  const sealed = sealTill({ consumerKey: "k", consumerSecret: "s", passkey: "p", shortcode: "3704601" });
  assert.equal(sealed.shortcode, "3704601");
  assert.ok(isSealed(sealed.consumerKey) && isSealed(sealed.consumerSecret) && isSealed(sealed.passkey));
  const opened = openTill(sealed);
  assert.deepEqual([opened.consumerKey, opened.consumerSecret, opened.passkey], ["k", "s", "p"]);
});

test("a tampered value is refused, not misread", () => {
  const sealed = seal("secret");
  const tampered = sealed.slice(0, -4) + (sealed.endsWith("AAAA") ? "BBBB" : "AAAA");
  assert.throws(() => open(tampered));
});
