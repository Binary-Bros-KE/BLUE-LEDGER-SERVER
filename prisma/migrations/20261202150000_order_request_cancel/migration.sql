-- Customer Order Requests: cancelled after approval (who, when, why), and a rejected order's refund record.
ALTER TABLE "order_requests" ADD COLUMN "cancelledById" TEXT;
ALTER TABLE "order_requests" ADD COLUMN "cancelledAt" TIMESTAMP(3);
ALTER TABLE "order_requests" ADD COLUMN "cancelReason" TEXT;
ALTER TABLE "order_requests" ADD COLUMN "refundedAt" TIMESTAMP(3);
ALTER TABLE "order_requests" ADD COLUMN "refundedById" TEXT;
ALTER TABLE "order_requests" ADD COLUMN "refundReference" TEXT;
