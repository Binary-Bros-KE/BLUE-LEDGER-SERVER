-- Expenses: who was paid (custom profile feature "expenseServiceProvider" makes the forms require it).
ALTER TABLE "expenses" ADD COLUMN "serviceProvider" TEXT;
