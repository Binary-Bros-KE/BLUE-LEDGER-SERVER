-- Purchases from suppliers who trade in dollars (lib/exchange-rates.ts). The books stay in KES;
-- each purchase / balance entry keeps the shillings-per-dollar rate it was recorded at.
ALTER TABLE "suppliers" ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'KES';
ALTER TABLE "purchases" ADD COLUMN "exchangeRate" DOUBLE PRECISION;
ALTER TABLE "supplier_balance_entries" ADD COLUMN "exchangeRate" DOUBLE PRECISION;

-- The daily USD -> KES market rate, shared by every business (not tenant data, so no RLS).
CREATE TABLE "exchange_rates" (
    "id" TEXT NOT NULL,
    "base" TEXT NOT NULL,
    "quote" TEXT NOT NULL,
    "rateDate" TEXT NOT NULL,
    "rate" DOUBLE PRECISION NOT NULL,
    "source" TEXT NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "exchange_rates_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "exchange_rates_base_quote_rateDate_key" ON "exchange_rates"("base", "quote", "rateDate");
