-- AlterTable
ALTER TABLE "dropship_product_links" ADD COLUMN     "lastSupplierBuyingCents" INTEGER,
ADD COLUMN     "lastSupplierSellingCents" INTEGER;

-- CreateTable
-- Registry table like dropship_connections (not RLS-protected); only ever read filtered by
-- resellerTenantId.
CREATE TABLE "dropship_price_events" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "resellerTenantId" TEXT NOT NULL,
    "supplierName" TEXT NOT NULL,
    "resellerProductId" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "sku" TEXT,
    "kind" TEXT NOT NULL,
    "supplierBuyingBeforeCents" INTEGER,
    "supplierBuyingAfterCents" INTEGER,
    "supplierSellingBeforeCents" INTEGER NOT NULL,
    "supplierSellingAfterCents" INTEGER NOT NULL,
    "resellerBuyingBeforeCents" INTEGER NOT NULL,
    "resellerBuyingAfterCents" INTEGER NOT NULL,
    "resellerSellingBeforeCents" INTEGER NOT NULL,
    "resellerSellingAfterCents" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dropship_price_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dropship_price_events_resellerTenantId_createdAt_idx" ON "dropship_price_events"("resellerTenantId", "createdAt");

-- AddForeignKey
ALTER TABLE "dropship_price_events" ADD CONSTRAINT "dropship_price_events_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "dropship_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
