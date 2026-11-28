-- AlterTable
-- Price following, default off: every existing connection keeps its reseller's own prices.
ALTER TABLE "dropship_connections" ADD COLUMN     "followPrices" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "sellingMarkupBp" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "priceRoundingCents" INTEGER NOT NULL DEFAULT 100;

-- AlterTable
ALTER TABLE "dropship_product_links" ADD COLUMN     "lastPriceSignature" TEXT;
