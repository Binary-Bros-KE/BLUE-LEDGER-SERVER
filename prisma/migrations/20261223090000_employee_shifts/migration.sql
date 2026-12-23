-- Shifts (custom profile "shiftTracking"): server-only, see services/shift-service.ts. One row per
-- employee per business day; a PC records its shifts offline and reports them later.
CREATE TABLE "employee_shifts" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "shiftDate" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "startDevice" TEXT,
    "endedAt" TIMESTAMP(3),
    "endDevice" TEXT,
    "closedLateAt" TIMESTAMP(3),
    "reopenedAt" TIMESTAMP(3),
    "reopenedById" TEXT,
    "startNotifiedAt" TIMESTAMP(3),
    "endNotifiedAt" TIMESTAMP(3),
    "notEndedNotifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_shifts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "employee_shifts_tenantId_employeeId_shiftDate_key" ON "employee_shifts"("tenantId", "employeeId", "shiftDate");
CREATE INDEX "employee_shifts_tenantId_shiftDate_idx" ON "employee_shifts"("tenantId", "shiftDate");

ALTER TABLE "employee_shifts" ADD CONSTRAINT "employee_shifts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Same tenant isolation as every other tenant table.
ALTER TABLE "employee_shifts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "employee_shifts" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "employee_shifts"
  USING ("tenantId" = current_setting('app.tenant_id', true));
