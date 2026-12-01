-- "B/C before / after delivery", frozen when an order request is approved.
ALTER TABLE "order_requests" ADD COLUMN "balanceBeforeCents" INTEGER;
ALTER TABLE "order_requests" ADD COLUMN "balanceAfterCents" INTEGER;
