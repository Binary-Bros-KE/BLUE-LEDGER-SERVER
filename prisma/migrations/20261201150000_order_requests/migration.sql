-- Customer Order Requests (custom profile "orderApprovals"): server-only, see services/order-request-service.ts.
CREATE TABLE "order_requests" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "requestNumber" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "stockSource" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "originalPayload" JSONB NOT NULL,
    "totalCents" INTEGER NOT NULL,
    "requestedById" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "editedById" TEXT,
    "editedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "saleId" TEXT,
    "releasedById" TEXT,
    "releasedAt" TIMESTAMP(3),
    "deliveredById" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "completedById" TEXT,
    "completedAt" TIMESTAMP(3),
    "events" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "order_requests_tenantId_requestNumber_key" ON "order_requests"("tenantId", "requestNumber");
CREATE INDEX "order_requests_tenantId_status_idx" ON "order_requests"("tenantId", "status");

ALTER TABLE "order_requests" ADD CONSTRAINT "order_requests_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Same tenant isolation as every other tenant table.
ALTER TABLE "order_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "order_requests"
  USING ("tenantId" = current_setting('app.tenant_id', true));
