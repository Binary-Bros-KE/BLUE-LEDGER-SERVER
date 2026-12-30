-- Shared product catalogue (lib/product-catalogue.ts). Global: no tenant, no RLS.
CREATE TABLE "product_catalogue" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "brand" TEXT,
    "barcode" TEXT,
    "categoryName" TEXT,
    "description" TEXT,
    "unitOfMeasure" TEXT,
    "unitConfigJson" JSONB,
    "taxType" TEXT NOT NULL DEFAULT 'vat',
    "pricesTaxInclusive" BOOLEAN,
    "image" JSONB,
    "sellingPriceCents" DOUBLE PRECISION NOT NULL,
    "buyingPriceCents" DOUBLE PRECISION NOT NULL,
    "businessTypes" TEXT[],
    "shopCount" INTEGER NOT NULL,
    "searchText" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "product_catalogue_pkey" PRIMARY KEY ("id")
);
