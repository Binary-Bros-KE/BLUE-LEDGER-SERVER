CREATE TABLE "after_sales" (
 "id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE, "deviceId" TEXT NOT NULL,
 "serviceNumber" TEXT NOT NULL,
 "customerId" TEXT NOT NULL,
 "customerName" TEXT NOT NULL,
 "customerPhone" TEXT NOT NULL,
 "productId" TEXT NOT NULL,
 "productName" TEXT NOT NULL,
 "productSku" TEXT NOT NULL,
 "dateReceived" TEXT NOT NULL,
 "purchaseReceiptDate" TEXT NOT NULL,
 "warrantyStatus" TEXT NOT NULL,
 "productIssue" TEXT NOT NULL,
 "howToRepair" TEXT NOT NULL,
 "costCoveredBy" TEXT NOT NULL,
 "dateRepaired" TEXT,
 "returnToCustomerDate" TEXT,
 "remarks" TEXT NOT NULL,
 "status" TEXT NOT NULL,
 "history" JSONB NOT NULL,
 "localCreatedAt" TIMESTAMP(3) NOT NULL, "localUpdatedAt" TIMESTAMP(3) NOT NULL, "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "after_sales_status_check" CHECK ("status" IN ('received','repairing','repaired','returned','completed')),
 CONSTRAINT "after_sales_warranty_check" CHECK ("warrantyStatus" IN ('valid','expired')),
 CONSTRAINT "after_sales_cost_check" CHECK ("costCoveredBy" IN ('customer','company'))
);
CREATE INDEX "after_sales_tenantId_status_idx" ON "after_sales"("tenantId","status");
CREATE INDEX "after_sales_tenantId_syncedAt_idx" ON "after_sales"("tenantId","syncedAt");
ALTER TABLE "after_sales" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "after_sales" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "after_sales" USING ("tenantId" = current_setting('app.tenant_id', true)) WITH CHECK ("tenantId" = current_setting('app.tenant_id', true));
