-- Custom profile feature "expenseApprovals": only approved expenses count. Every existing row is approved
-- (filled through the column default: an UPDATE on this RLS table would see no rows).
ALTER TABLE "expenses" ADD COLUMN "approvalStatus" TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE "expenses" ADD COLUMN "approvalDecidedBy" TEXT;
ALTER TABLE "expenses" ADD COLUMN "approvalDecidedAt" TEXT;
ALTER TABLE "expenses" ADD COLUMN "approvalNote" TEXT;
