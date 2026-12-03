-- Customer Order Requests take their stock at dispatch, not approval. Existing orders already took it
-- at approval: the default marks them so (an UPDATE can't backfill this RLS table).
ALTER TABLE "order_requests" ADD COLUMN "stockDeducted" BOOLEAN NOT NULL DEFAULT true;
