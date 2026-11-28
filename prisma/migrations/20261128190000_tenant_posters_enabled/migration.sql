-- AlterTable
-- Admin-only switch, default off: no tenant gets social posters until it is turned on.
ALTER TABLE "tenants" ADD COLUMN     "postersEnabled" BOOLEAN NOT NULL DEFAULT false;
