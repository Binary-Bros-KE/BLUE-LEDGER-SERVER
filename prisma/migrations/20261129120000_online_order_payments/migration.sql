-- Storefront order payments (Phase 1: M-Pesa STK push from checkout).

-- Unguessable per-order token for the shopper's order page / Pay now. Existing orders get one too.
ALTER TABLE "online_orders" ADD COLUMN "publicToken" TEXT;
UPDATE "online_orders" SET "publicToken" = gen_random_uuid()::text WHERE "publicToken" IS NULL;
ALTER TABLE "online_orders" ALTER COLUMN "publicToken" SET NOT NULL;
CREATE UNIQUE INDEX "online_orders_publicToken_key" ON "online_orders"("publicToken");

-- An STK push can pay a storefront order instead of a POS sale.
ALTER TABLE "mpesa_transactions" ADD COLUMN "onlineOrderId" TEXT;
ALTER TABLE "mpesa_transactions" ADD COLUMN "appliedAt" TIMESTAMP(3);
CREATE INDEX "mpesa_transactions_onlineOrderId_idx" ON "mpesa_transactions"("onlineOrderId");
