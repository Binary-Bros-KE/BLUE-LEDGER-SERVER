import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { addedInvoicePayments } from "../src/lib/invoice-payment-notices.ts";

const now = Date.parse("2026-12-02T12:00:00Z");
const payment = (id = "p1", extra = {}) => ({ id, amountCents: 264200, receivedBy: "cashier", receivedByName: "Scott Evans", paymentMethodName: "M-Pesa", receivedAt: new Date(now).toISOString(), ...extra });

function evaluate(source, bindings) {
  const exports = {};
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function("exports", ...Object.keys(bindings), code)(exports, ...Object.values(bindings));
  return exports;
}

function sourceFunction(file, name, nextMarker) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const start = source.indexOf("export async function " + name + "(");
  const end = source.indexOf(nextMarker, start);
  assert(start >= 0 && end > start);
  return source.slice(start, end);
}

const recordSource = sourceFunction("../src/services/mobile-invoices-service.ts", "recordPayment", "/** Records a final payment");
const paidSource = sourceFunction("../src/services/mobile-invoices-service.ts", "markPaid", "/** Creates a fresh unpaid invoice");

for (const name of ["recordPayment", "markPaid"]) {
  test(name + " alerts only after commit, never after a failed payment transaction", async () => {
    for (const rollback of [false, true]) {
      let committed = false;
      const alerts = [];
      const methods = evaluate(name === "recordPayment" ? recordSource : paidSource, {
        mobileRecordPaymentSchema: { parse: (v) => v }, mobileMarkPaidSchema: { parse: (v) => v },
        withTenantContext: async (_tenant, fn) => { const result = await fn({}); if (rollback) throw Error("rollback"); committed = true; return result; },
        requireInvoiceRow: async () => ({ balanceDueCents: 264200 }),
        applyPayment: async (_tx, _tenant, _employee, saleId, _payment, _mpesa, notices) => { notices.push({ saleId, payment: payment() }); return { id: saleId }; },
        notifyInvoicePayments: (tenant, notices) => { assert(committed); alerts.push({ tenant, notices }); },
      });
      const run = methods[name]("tenant", "cashier", "sale1", { paymentMethodId: "mpesa", amountCents: 264200 });
      if (rollback) { await assert.rejects(run, /rollback/); assert.equal(alerts.length, 0); }
      else { await run; assert.equal(alerts.length, 1); assert.equal(alerts[0].notices[0].saleId, "sale1"); }
    }
  });
}

test("sync alerts once per new payment ID, not on replay, unrelated edits or duplicate JSON entries", () => {
  const first = payment(), second = payment("p2");
  assert.deepEqual(addedInvoicePayments([first], [first, second, second], now), [second]);
  assert.deepEqual(addedInvoicePayments([first, second], [first, second], now), []);
  assert.deepEqual(addedInvoicePayments([first], [{ ...first, notes: "edited" }], now), []);
});

test("first desktop sync alerts recent collections without buzzing for imported old history", () => {
  const recent = payment();
  assert.deepEqual(addedInvoicePayments(null, [recent, payment("old", { receivedAt: "2025-01-01" })], now), [recent]);
});

test("refunds, invalid entries and payments without a known collector are not receipt alerts", () => {
  assert.deepEqual(addedInvoicePayments([], [null, {}, payment("refund", { amountCents: -1 }), payment("zero", { amountCents: 0 }), payment("unknown", { receivedBy: "" }), payment("date", { receivedAt: "invalid" })], now), []);
});

function notificationHarness({ configured = true, order = true } = {}) {
  const pushes = [], tasks = [];
  const tx = {
    tenant: { findUnique: async (q) => { assert.equal(q.where.id, "tenant"); return { currency: "KES" }; } },
    role: { findMany: async (q) => { assert.deepEqual(q.where, { tenantId: "tenant", isSuperAdmin: true }); return [{ id: "admin-role" }]; } },
    sale: { findMany: async (q) => { assert.equal(q.where.tenantId, "tenant"); assert.deepEqual(q.where.invoiceNumber, { not: null }); return [{ id: "sale1", invoiceNumber: "INV-1", customerId: "customer1" }]; } },
    employee: { findMany: async (q) => { assert.equal(q.where.status, "active"); assert.deepEqual(q.where.roleId.in, ["admin-role"]); return [{ id: "admin" }, { id: "cashier" }]; } },
    customer: { findMany: async (q) => { assert.equal(q.where.tenantId, "tenant"); return [{ id: "customer1", name: "Adia Homes" }]; } },
    orderRequest: { findMany: async (q) => { assert.equal(q.where.tenantId, "tenant"); return order ? [{ id: "order1", saleId: "sale1" }] : []; } },
  };
  const source = readFileSync(new URL("../src/services/invoice-payment-notification-service.ts", import.meta.url), "utf8").replace(/^import .*;$/gm, "");
  const methods = evaluate(source, {
    withTenantContext: (tenant, fn) => { assert.equal(tenant, "tenant"); const task = Promise.resolve().then(() => fn(tx)); tasks.push(task); return task; },
    pushConfigured: () => configured,
    notifyEmployees: (tenant, recipients, payload) => pushes.push({ tenant, recipients, payload }),
  });
  return { ...methods, pushes, tasks };
}

test("admin push includes payment details, skips the collector and links to its order", async () => {
  const h = notificationHarness(); const notice = { saleId: "sale1", payment: payment() };
  h.notifyInvoicePayments("tenant", [notice, notice]); await Promise.all(h.tasks);
  assert.equal(h.pushes.length, 1); assert.deepEqual(h.pushes[0].recipients, ["admin"]);
  const { payload } = h.pushes[0];
  assert(payload.body.startsWith("PAYMENT RECEIVED"));
  for (const text of ["Adia Homes", "KES 2,642.00", "M-Pesa", "Scott Evans"]) assert(payload.body.includes(text));
  assert(payload.title.includes("INV-1")); assert.equal(payload.url, "/?tab=order-requests&order=order1");
});

test("ordinary invoices link to invoices and disabled push does no notification work", async () => {
  const h = notificationHarness({ order: false }); h.notifyInvoicePayments("tenant", [{ saleId: "sale1", payment: payment() }]); await Promise.all(h.tasks);
  assert.equal(h.pushes[0].payload.url, "/?tab=invoices");
  const off = notificationHarness({ configured: false }); off.notifyInvoicePayments("tenant", [{ saleId: "sale1", payment: payment() }]);
  assert.equal(off.tasks.length, 0); assert.equal(off.pushes.length, 0);
});

test("a delayed collection on an existing invoice still alerts when the desktop reconnects", () => {
  const late = payment("late", { receivedAt: "2026-11-29T12:00:00Z" });
  assert.deepEqual(addedInvoicePayments([], [late], now), [late]);
});

const collectSource = sourceFunction("../src/services/mobile-customers-service.ts", "collectCustomerPayment", "// ---------------------------------------------------------------------------------------------");
test("split customer collections notify their committed invoice slices, while retries and rollbacks stay quiet", async () => {
  for (const mode of ["success", "retry", "rollback"]) {
    let committed = false; const alerts = [];
    const invoices = [{ id: "sale1", invoiceNumber: "INV-1", payments: mode === "retry" ? [{ id: "payment_batch_1", amountCents: 100 }] : [] }, { id: "sale2", invoiceNumber: "INV-2", payments: mode === "retry" ? [{ id: "payment_batch_2", amountCents: 50 }] : [] }];
    const tx = { customer: { findUnique: async () => ({ tenantId: "tenant" }) }, sale: { findMany: async () => invoices } };
    const methods = evaluate(collectSource, {
      mobileCollectCustomerPaymentSchema: { parse: (v) => v },
      withTenantContext: async (_tenant, fn) => { const result = await fn(tx); if (mode === "rollback") throw Error("rollback"); committed = true; return result; },
      loadCustomerDebt: async () => ({ totalDueCents: 300, invoices: [{ id: "sale1", invoiceNumber: "INV-1", outstandingCents: 100 }, { id: "sale2", invoiceNumber: "INV-2", outstandingCents: 200 }] }),
      paymentStorefrontScope: async () => null,
      applyPayment: async (_tx, _tenant, _actor, saleId, entry, _mpesa, notices) => { notices.push({ saleId, payment: payment(entry.id, { amountCents: entry.amountCents }) }); },
      notifyInvoicePayments: (_tenant, notices) => { assert(committed); alerts.push(...notices); },
      NotFoundError: Error, HttpError: Error,
    });
    const run = methods.collectCustomerPayment("tenant", "cashier", "customer1", { id: "batch", amountCents: 150, paymentMethodId: "mpesa" });
    if (mode === "rollback") { await assert.rejects(run, /rollback/); assert.equal(alerts.length, 0); }
    else { await run; assert.equal(alerts.length, mode === "retry" ? 0 : 2); if (mode === "success") assert.deepEqual(alerts.map((n) => n.payment.amountCents), [100, 50]); }
  }
});
