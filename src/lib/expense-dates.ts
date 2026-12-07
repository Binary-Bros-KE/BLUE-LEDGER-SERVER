import type { Prisma } from "@prisma/client";
import { hasProfileFeature } from "./custom-profiles.js";

/**
 * Which day an expense counts on. Normally its own expenseDate. With custom profile feature
 * "expenseApprovals" an expense that went through approval counts on the day it was APPROVED
 * (approvalDecidedAt), since staff often record expenses days after the fact (the client,
 * 2026-12-07); one approved straight away (recorded by an approver) keeps its own date.
 */
export function expensesByApproval(customProfiles: readonly string[] | null | undefined): boolean {
  return hasProfileFeature(customProfiles, "expenseApprovals");
}

/** Expenses counting in [start, endExclusive): startDay/endDay are the same bounds as YYYY-MM-DD. */
export function expensesInPeriod(byApproval: boolean, startDay: string, endDay: string, start: Date, endExclusive: Date): Prisma.ExpenseWhereInput {
  const byDate: Prisma.ExpenseWhereInput = { expenseDate: { gte: startDay, lt: endDay } };
  if (!byApproval) return byDate;
  return {
    OR: [
      { approvalDecidedAt: null, ...byDate },
      { approvalDecidedAt: { gte: start.toISOString(), lt: endExclusive.toISOString() } },
    ],
  };
}

/** When an expense happened for listings (Transactions): its approval with the feature, else its date. */
export function expenseOccurredAt(byApproval: boolean, expense: { expenseDate: string; approvalDecidedAt: string | null }): string {
  return byApproval && expense.approvalDecidedAt ? expense.approvalDecidedAt : expense.expenseDate;
}
