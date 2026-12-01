-- Custom profile sales region (lib/custom-profiles.ts salesRegions), e.g. Nairobi / Upcountry.
ALTER TABLE "customers" ADD COLUMN "salesRegion" TEXT;
