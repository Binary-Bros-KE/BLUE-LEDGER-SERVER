-- Customer Order Requests: photos of the signed delivery note (custom profile feature "deliveryProof").
ALTER TABLE "order_requests" ADD COLUMN "deliveryProofs" JSONB NOT NULL DEFAULT '[]';
