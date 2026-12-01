-- Who recorded an expense: with custom profile feature "expenseApprovals" a non-approver sees only their own.
ALTER TABLE "expenses" ADD COLUMN "createdBy" TEXT;
