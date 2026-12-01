-- A customer's balance brought forward: an unpaid invoice that is never counted as a sale.
ALTER TABLE "sales" ADD COLUMN "isBalanceForward" BOOLEAN NOT NULL DEFAULT false;
