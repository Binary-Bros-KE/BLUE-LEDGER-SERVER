import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
const bundle = await build({
  entryPoints: ["src/services/after-sales-service.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["@prisma/client"],
  logLevel: "silent",
  plugins: [
    {
      name: "in-memory-tenant-context",
      setup(b) {
        b.onResolve({ filter: /tenant-context\.js$/ }, () => ({
          path: "context",
          namespace: "test",
        }));
        b.onLoad({ filter: /.*/, namespace: "test" }, () => ({
          contents:
            "export const withTenantContext=(tenantId,fn)=>fn(globalThis.afterSalesTx(tenantId));",
          loader: "js",
        }));
      },
    },
  ],
});
const mod = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
);
const service = mod.exports;
let rows, permissions, afterSalesCrud, isSuperAdmin;
const customer = {
    id: "c1",
    tenantId: "t1",
    name: "Mary",
    phone: "0712345678",
  },
  product = { id: "p1", tenantId: "t1", name: "Television", sku: "TV1" };
const input = {
  dateReceived: "2026-11-20",
  customerId: "c1",
  purchaseReceiptDate: "2026-01-01",
  warrantyStatus: "valid",
  productId: "p1",
  productIssue: "No power",
  howToRepair: "",
  costCoveredBy: "company",
  dateRepaired: null,
  returnToCustomerDate: null,
  remarks: "",
};
beforeEach(() => {
  rows = new Map();
  afterSalesCrud = true;
  isSuperAdmin = false;
  permissions = { after_sales: ["view", "create", "edit"] };
  globalThis.afterSalesTx = (tenantId) => ({
    $executeRaw: async () => 0,
    employee: {
      findFirst: async ({ where }) =>
        where.id === "e1" && where.tenantId === tenantId
          ? {
              id: "e1",
              tenantId,
              firstName: "Test",
              lastName: "Employee",
              roleId: "r1",
              afterSalesCrud,
              status: "active",
            }
          : null,
    },
    role: {
      findFirst: async () => ({
        isSuperAdmin,
        permissionsJson: permissions,
        roleName: "Custom",
      }),
    },
    tenant: { findUnique: async () => ({ customProfiles: [] }) },
    customer: {
      findFirst: async ({ where }) =>
        where.id === customer.id && where.tenantId === customer.tenantId
          ? customer
          : null,
      findMany: async () => (tenantId === "t1" ? [customer] : []),
    },
    product: {
      findFirst: async ({ where }) =>
        where.id === product.id && where.tenantId === product.tenantId
          ? product
          : null,
      findMany: async () => (tenantId === "t1" ? [product] : []),
    },
    afterSalesCase: {
      findFirst: async ({ where }) => {
        const row = rows.get(where.id);
        return row?.tenantId === where.tenantId ? structuredClone(row) : null;
      },
      findMany: async () =>
        [...rows.values()]
          .filter((r) => r.tenantId === tenantId)
          .map((r) => structuredClone(r)),
      create: async ({ data }) => {
        if (rows.has(data.id)) throw Error("duplicate id");
        rows.set(data.id, structuredClone(data));
        return structuredClone(data);
      },
      update: async ({ where, data }) => {
        const updated = { ...rows.get(where.id), ...structuredClone(data) };
        rows.set(where.id, updated);
        return structuredClone(updated);
      },
    },
  });
});
const create = () =>
  service.saveAfterSales("t1", "e1", { id: "after_sales_case1", input }, true);
test("phone create has sync timestamps, directory snapshots, and idempotent retry", async () => {
  const a = await create(),
    b = await create();
  assert.equal(rows.size, 1);
  assert.equal(a.id, b.id);
  assert.equal(a.status, "received");
  assert.equal(a.customerName, "Mary");
  assert.equal(a.productName, "Television");
  assert.equal(a.history[0].by, "e1");
  assert.equal(rows.get(a.id).deviceId, "owner-app");
  assert.ok(rows.get(a.id).syncedAt instanceof Date);
  assert.equal((await service.listAfterSales("t1", "e1")).length, 1);
});
test("server enforces the full lifecycle and required repair/return dates", async () => {
  let c = await create();
  const advance = async (status) => {
    c = await service.advanceAfterSales("t1", "e1", {
      id: c.id,
      expectedUpdatedAt: c.updatedAt,
      status,
    });
  };
  await assert.rejects(() => advance("completed"), /next stage/);
  await advance("repairing");
  await assert.rejects(() => advance("repaired"), /repair date/);
  c = await service.saveAfterSales(
    "t1",
    "e1",
    {
      id: c.id,
      expectedUpdatedAt: c.updatedAt,
      input: {
        ...c,
        howToRepair: "Replaced board",
        dateRepaired: "2026-11-21",
      },
    },
    false,
  );
  await advance("repaired");
  await assert.rejects(() => advance("returned"), /returned/);
  c = await service.saveAfterSales(
    "t1",
    "e1",
    {
      id: c.id,
      expectedUpdatedAt: c.updatedAt,
      input: { ...c, returnToCustomerDate: "2026-11-22" },
    },
    false,
  );
  await advance("returned");
  await advance("completed");
  assert.equal(c.history.length, 7);
});
test("stale phone saves and status actions return 409 without changing data", async () => {
  const old = await create();
  const current = await service.saveAfterSales(
    "t1",
    "e1",
    {
      id: old.id,
      expectedUpdatedAt: old.updatedAt,
      input: { ...input, remarks: "New work" },
    },
    false,
  );
  await assert.rejects(
    () =>
      service.saveAfterSales(
        "t1",
        "e1",
        { id: old.id, expectedUpdatedAt: old.updatedAt, input },
        false,
      ),
    (e) => e.status === 409,
  );
  await assert.rejects(
    () =>
      service.advanceAfterSales("t1", "e1", {
        id: old.id,
        expectedUpdatedAt: old.updatedAt,
        status: "repairing",
      }),
    (e) => e.status === 409,
  );
  assert.equal(rows.get(current.id).remarks, "New work");
});
test("tenants, live permissions, and existing customer/product references are checked", async () => {
  const c = await create();
  assert.deepEqual(await service.listAfterSales("t2", "e1"), []);
  await assert.rejects(
    () =>
      service.saveAfterSales(
        "t2",
        "e1",
        { id: c.id, expectedUpdatedAt: c.updatedAt, input },
        false,
      ),
    (e) => e.status === 404,
  );
  await assert.rejects(
    () => service.saveAfterSales("t2", "e1", { id: "foreign", input }, true),
    /existing customer/,
  );
  afterSalesCrud = false;
  permissions = { after_sales: ["view", "create", "edit"] };
  await assert.rejects(create, (e) => e.status === 403);
  await assert.rejects(
    () =>
      service.advanceAfterSales("t1", "e1", {
        id: c.id,
        expectedUpdatedAt: c.updatedAt,
        status: "repairing",
      }),
    (e) => e.status === 403,
  );
});

test("a desktop clock in the future never moves the delta-pull cursor into the future", async () => {
  const c = await create();
  const row = rows.get(c.id);
  row.localUpdatedAt = new Date("2099-01-01T00:00:00.000Z");
  const updated = await service.saveAfterSales(
    "t1",
    "e1",
    {
      id: c.id,
      expectedUpdatedAt: row.localUpdatedAt.toISOString(),
      input: { ...input, remarks: "Clock-safe edit" },
    },
    false,
  );
  assert.ok(
    Date.parse(updated.updatedAt) > Date.parse("2099-01-01T00:00:00.000Z"),
  );
  assert.ok(rows.get(c.id).syncedAt.getTime() <= Date.now());
});

test("stage actions save the requested date and status together, with rollback on invalid dates", async () => {
  let c = await create();
  c = await service.advanceAfterSales("t1", "e1", {
    id: c.id,
    expectedUpdatedAt: c.updatedAt,
    status: "repairing",
  });
  await assert.rejects(() =>
    service.advanceAfterSales("t1", "e1", {
      id: c.id,
      expectedUpdatedAt: c.updatedAt,
      status: "repaired",
      dateRepaired: "2026-11-19",
      howToRepair: "Fixed board",
    }),
  );
  assert.equal(rows.get(c.id).status, "repairing");
  assert.equal(rows.get(c.id).dateRepaired, null);
  c = await service.advanceAfterSales("t1", "e1", {
    id: c.id,
    expectedUpdatedAt: c.updatedAt,
    status: "repaired",
    dateRepaired: "2026-11-21",
    howToRepair: "Fixed board",
  });
  assert.equal(c.dateRepaired, "2026-11-21");
  assert.equal(c.returnToCustomerDate, null);
  await assert.rejects(() =>
    service.advanceAfterSales("t1", "e1", {
      id: c.id,
      expectedUpdatedAt: c.updatedAt,
      status: "returned",
      returnToCustomerDate: "2026-11-20",
    }),
  );
  assert.equal(rows.get(c.id).status, "repaired");
  assert.equal(rows.get(c.id).returnToCustomerDate, null);
  c = await service.advanceAfterSales("t1", "e1", {
    id: c.id,
    expectedUpdatedAt: c.updatedAt,
    status: "returned",
    returnToCustomerDate: "2026-11-24",
  });
  assert.equal(c.returnToCustomerDate, "2026-11-24");
  assert.equal(c.dateRepaired, "2026-11-21");
  assert.deepEqual(
    c.history.map((e) => e.action),
    ["created", "status", "status", "status"],
  );
});

test("viewers need no role grant, employee access is live, and Super Admins bypass the switch", async () => {
  permissions = {};
  const c = await create();
  afterSalesCrud = false;
  assert.equal((await service.listAfterSales("t1", "e1")).length, 1);
  await assert.rejects(
    () =>
      service.saveAfterSales(
        "t1",
        "e1",
        { id: c.id, expectedUpdatedAt: c.updatedAt, input },
        false,
      ),
    (e) => e.status === 403,
  );
  isSuperAdmin = true;
  assert.equal(
    (
      await service.advanceAfterSales("t1", "e1", {
        id: c.id,
        expectedUpdatedAt: c.updatedAt,
        status: "repairing",
      })
    ).status,
    "repairing",
  );
});
