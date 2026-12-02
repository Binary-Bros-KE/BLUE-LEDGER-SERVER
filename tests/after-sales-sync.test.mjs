import { test } from "node:test";
import assert from "node:assert/strict";
import { afterSalesSyncConflict } from "../src/lib/after-sales-sync.ts";
const at = "2026-12-02T10:00:00.000Z",
  later = "2026-12-02T11:00:00.000Z";
test("new desktop services and exact retry replays are accepted", () => {
  assert.equal(afterSalesSyncConflict(null, { status: "received" }), false);
  assert.equal(
    afterSalesSyncConflict(
      { status: "repairing", localUpdatedAt: new Date(at) },
      { status: "repairing", localUpdatedAt: at, baseUpdatedAt: "2026-01-01" },
    ),
    false,
  );
});
test("a mobile edit prevents a stale desktop from overwriting it", () => {
  const current = { status: "repairing", localUpdatedAt: new Date(later) };
  assert.equal(
    afterSalesSyncConflict(current, {
      status: "repairing",
      localUpdatedAt: "2026-12-02T12:00:00Z",
      baseUpdatedAt: at,
    }),
    true,
  );
  assert.equal(
    afterSalesSyncConflict(current, {
      status: "repairing",
      localUpdatedAt: at,
    }),
    true,
  );
});
test("offline desktop progress can sync several stages but never regress status", () => {
  const current = { status: "repairing", localUpdatedAt: new Date(at) };
  assert.equal(
    afterSalesSyncConflict(current, {
      status: "completed",
      localUpdatedAt: later,
      baseUpdatedAt: at,
    }),
    false,
  );
  assert.equal(
    afterSalesSyncConflict(current, {
      status: "received",
      localUpdatedAt: later,
      baseUpdatedAt: at,
    }),
    true,
  );
});

test("same-millisecond edits with different content are a conflict, not a replay", () => {
  assert.equal(
    afterSalesSyncConflict(
      {
        status: "repairing",
        localUpdatedAt: new Date(at),
        remarks: "Phone edit",
      },
      {
        status: "repairing",
        localUpdatedAt: at,
        remarks: "PC edit",
        baseUpdatedAt: "2026-12-02T09:00:00Z",
      },
    ),
    true,
  );
});

test("JSONB object key order does not turn an exact history replay into a conflict", () => {
  assert.equal(
    afterSalesSyncConflict(
      {
        status: "received",
        localUpdatedAt: new Date(at),
        history: [{ by: "e1", at, status: "received", action: "created" }],
      },
      {
        status: "received",
        localUpdatedAt: at,
        history: [{ action: "created", status: "received", at, by: "e1" }],
        baseUpdatedAt: null,
      },
    ),
    false,
  );
});

test("sync rejects malformed audit events before either client can receive them", async () => {
  const { afterSalesSyncSchema } =
    await import("../src/schemas/after-sales.ts");
  const row = {
    id: "as1",
    serviceNumber: "AS-1",
    customerId: "c1",
    customerName: "Mary",
    customerPhone: "0712345678",
    productId: "p1",
    productName: "TV",
    productSku: "TV1",
    dateReceived: "2026-11-20",
    purchaseReceiptDate: "2026-01-01",
    warrantyStatus: "valid",
    productIssue: "No power",
    howToRepair: "",
    costCoveredBy: "company",
    dateRepaired: null,
    returnToCustomerDate: null,
    remarks: "",
    status: "received",
    localCreatedAt: at,
    localUpdatedAt: at,
    history: [
      { at, by: "e1", byName: "Jane", status: "received", action: "created" },
    ],
  };
  assert.equal(afterSalesSyncSchema.safeParse(row).success, true);
  assert.equal(
    afterSalesSyncSchema.safeParse({
      ...row,
      history: [{ ...row.history[0], status: "unknown" }],
    }).success,
    false,
  );
  assert.equal(
    afterSalesSyncSchema.safeParse({ ...row, history: [] }).success,
    false,
  );
});
