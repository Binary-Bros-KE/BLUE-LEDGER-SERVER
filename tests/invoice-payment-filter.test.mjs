import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { invoiceIdsWithPayment, paymentDateRangeSchema } from "../src/lib/invoice-payment-filter.ts";
const range = { paymentFrom: "2026-11-24T21:00:00.000Z", paymentTo: "2026-11-25T21:00:00.000Z" };

function extract(file, name, bindings) {
  const text = readFileSync(new URL(file, import.meta.url), "utf8");
  const source = ts.createSourceFile("source.ts", text, ts.ScriptTarget.Latest, true);
  const fn = source.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert(fn); const exports = {};
  const js = ts.transpileModule(fn.getText(source), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function("exports", ...Object.keys(bindings), js)(exports, ...Object.values(bindings)); return exports[name];
}

test("range accepts one calendar day and rejects incomplete, reversed or oversized ranges", () => {
  assert.deepEqual(paymentDateRangeSchema.parse(range), range);
  assert.deepEqual(paymentDateRangeSchema.parse({}), {});
  for (const value of [{ paymentFrom: range.paymentFrom }, { ...range, paymentTo: range.paymentFrom }, { ...range, paymentTo: "2026-11-30T21:00:00.000Z" }]) assert(!paymentDateRangeSchema.safeParse(value).success);
});

test("payment lookup binds tenant and dates and checks positive payments with exclusive end boundary", async () => {
  const tx = { $queryRaw: async (strings, ...values) => {
    const sql = strings.join("?"); assert(sql.includes("tenant_id = ?")); assert(sql.includes("invoice_number IS NOT NULL"));
    assert(sql.includes("@.amountCents > 0")); assert(sql.includes("@.receivedAt >= $from")); assert(sql.includes("@.receivedAt < $to"));
    assert.deepEqual(values, ["tenant", range.paymentFrom, range.paymentTo]); return [{ id: "old-invoice-with-new-payment" }];
  } };
  assert.deepEqual(await invoiceIdsWithPayment(tx, "tenant", range), ["old-invoice-with-new-payment"]);
  assert.equal(await invoiceIdsWithPayment({ $queryRaw() { assert.fail("No filter must not query payment history"); } }, "tenant", {}), undefined);
});

test("mobile invoice filtering applies matched IDs before the result limit and retains staff/location scope", async () => {
  let called = false;
  const tx = {
    $queryRaw: async () => [{ id: "old-invoice-with-new-payment" }],
    sale: { findMany: async (query) => { called = true; assert.deepEqual(query.where.id, { in: ["old-invoice-with-new-payment"] }); assert.equal(query.where.tenantId, "tenant"); assert.equal(query.where.locationId, "shop"); assert.deepEqual(query.where.customerId, { in: ["owned-customer"] }); assert.equal(query.take, 200); return []; } },
    customer: { findMany: async () => [{ id: "owned-customer", name: "Customer" }] },
    location: { findMany: async () => [] }, employee: { findMany: async () => [] },
  };
  const list = extract("../src/services/mobile-sales-service.ts", "listInvoices", {
    prisma: { tenant: { findUniqueOrThrow: async () => ({ currency: "KES" }) } }, withTenantContext: (_id, fn) => fn(tx),
    ownCustomersWhere: (id) => ({ createdBy: id }), invoiceIdsWithPayment, computePaymentStatus() {},
  });
  assert.deepEqual(await list("tenant", "shop", "cashier", range), []); assert(called);
});

test("COR filtering applies payment invoice IDs before its limit and keeps permission-aware mapping", async () => {
  let mapped = false;
  const tx = { $queryRaw: async () => [], orderRequest: { findMany: async (query) => { assert.deepEqual(query.where.saleId, { in: [] }); assert.equal(query.where.tenantId, "tenant"); assert.equal(query.where.status, "completed"); assert.equal(query.take, 500); return []; } } };
  const list = extract("../src/services/order-request-service.ts", "listOrderRequests", {
    paymentDateRangeSchema, orderRequestListSchema: { parse: (v) => v }, withTenantContext: (_id, fn) => fn(tx), requireEnabled: async () => {}, loadActor: async () => ({ id: "cashier" }), invoiceIdsWithPayment,
    toListItems: async (_tx, tenant, actor, rows) => { assert.equal(tenant, "tenant"); assert.equal(actor.id, "cashier"); mapped = true; return rows; },
  });
  assert.deepEqual(await list("tenant", "cashier", { ...range, status: "completed" }), []); assert(mapped);
});
