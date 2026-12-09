-- A customer's default payment terms (custom profile feature "customerPaymentTerms"): 0 = cash before
-- delivery, otherwise the days they have to pay; null = chosen on each order.
ALTER TABLE "customers" ADD COLUMN "paymentTermsDays" INTEGER;
