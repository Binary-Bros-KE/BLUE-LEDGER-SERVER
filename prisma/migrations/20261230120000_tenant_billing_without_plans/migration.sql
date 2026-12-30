-- Plans retired: each tenant carries its own limits. Copied from its current plan (devices from
-- its own override first), so nothing changes for any business. tenants/subscriptions have no RLS.
ALTER TABLE "tenants" ADD COLUMN "maxBranches" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "tenants" ADD COLUMN "maxUsers" INTEGER NOT NULL DEFAULT 5;
ALTER TABLE "tenants" ADD COLUMN "maxDevices" INTEGER NOT NULL DEFAULT 5;

UPDATE "tenants" t
SET "maxBranches" = p."maxBranches",
    "maxUsers" = p."maxUsers",
    "maxDevices" = COALESCE(t."maxDevicesOverride", p."maxDevices"),
    "ecommerceEnabled" = t."ecommerceEnabled" OR p."featureEcommerce"
FROM "subscriptions" s
JOIN "plans" p ON p."id" = s."planId"
WHERE s."tenantId" = t."id";

UPDATE "tenants" SET "maxDevices" = "maxDevicesOverride" WHERE "maxDevicesOverride" IS NOT NULL
  AND "id" NOT IN (SELECT "tenantId" FROM "subscriptions");

ALTER TABLE "subscriptions" ALTER COLUMN "planId" DROP NOT NULL;
