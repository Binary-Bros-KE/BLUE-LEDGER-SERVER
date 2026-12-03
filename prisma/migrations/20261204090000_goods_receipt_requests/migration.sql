-- Goods Received approvals (custom profile "receiptApprovals"): server-only, see
-- services/goods-receipt-request-service.ts. A pending note changes no stock; approving it records
-- the real Goods Received note (stock_receipts + stock_movements) in the same transaction.
CREATE TABLE "goods_receipt_requests" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "requestNumber" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "fromLocationId" TEXT,
    "payload" JSONB NOT NULL,
    "requestedById" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "receiptId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "goods_receipt_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "goods_receipt_requests_tenantId_requestNumber_key" ON "goods_receipt_requests"("tenantId", "requestNumber");
CREATE INDEX "goods_receipt_requests_tenantId_status_idx" ON "goods_receipt_requests"("tenantId", "status");

ALTER TABLE "goods_receipt_requests" ADD CONSTRAINT "goods_receipt_requests_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Same tenant isolation as every other tenant table.
ALTER TABLE "goods_receipt_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "goods_receipt_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "goods_receipt_requests"
  USING ("tenantId" = current_setting('app.tenant_id', true));
