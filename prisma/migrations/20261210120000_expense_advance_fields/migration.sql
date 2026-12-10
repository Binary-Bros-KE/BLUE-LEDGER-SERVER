-- Custom profile feature "expenseAdvanceFields": optional borrowed before / amount after (salary
-- advances) and the payment message an approver attaches.
ALTER TABLE "expenses" ADD COLUMN "borrowedBeforeCents" INTEGER;
ALTER TABLE "expenses" ADD COLUMN "amountAfterCents" INTEGER;
ALTER TABLE "expenses" ADD COLUMN "paymentMessage" TEXT;
