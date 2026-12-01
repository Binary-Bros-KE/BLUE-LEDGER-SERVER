-- AlterTable
-- Admin-only: client-specific profiles (lib/custom-profiles.ts). Empty for every existing tenant.
ALTER TABLE "tenants" ADD COLUMN     "customProfiles" TEXT[] DEFAULT ARRAY[]::TEXT[];
