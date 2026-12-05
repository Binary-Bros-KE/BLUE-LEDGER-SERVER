-- Which phone or desktop made each approval decision (lib/decision-device.ts). Server-only.
CREATE TABLE "approval_devices" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "device" TEXT,
    "ip" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_devices_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "approval_devices_tenantId_recordId_idx" ON "approval_devices"("tenantId", "recordId");

ALTER TABLE "approval_devices" ADD CONSTRAINT "approval_devices_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Same tenant isolation as every other tenant table.
ALTER TABLE "approval_devices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "approval_devices" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "approval_devices"
  USING ("tenantId" = current_setting('app.tenant_id', true));
