import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { ConflictError, HttpError, NotFoundError } from "../lib/http-error.js";
import { ensureEmployeeMobileSequence, mintMobileDocumentNumber } from "../lib/mobile-numbering.js";
import { withTenantContext } from "../lib/tenant-context.js";
import type { MobileSession } from "../middleware/mobile-auth.js";
import { prisma } from "../prisma.js";
import {
  type MobileExpenseInput,
  mobileCreateExpenseCategorySchema,
  mobileCreateExpenseSchema,
  mobileExpenseInputSchema,
} from "../schemas/mobile.js";
import { OWNER_APP_DEVICE_ID } from "./mobile-checkout-service.js";
import { employeesAllowed } from "./order-request-service.js";
import { notifyEmployees, pushConfigured } from "./sale-notification-service.js";
import { hasProfileFeature } from "../lib/custom-profiles.js";

export type MobileExpenseListItem = {
  id: string;
  expenseNumber: string;
  expenseDate: string;
  categoryName: string;
  amountCents: number;
  paymentMethodName: string | null;
  locationName: string;
  reference: string | null;
  description: string | null;
  /** Who was paid (custom profile feature "expenseServiceProvider"). */
  serviceProvider: string | null;
  /** Custom profile feature "expenseAdvanceFields". */
  borrowedBeforeCents: number | null;
  amountAfterCents: number | null;
  paymentMessage: string | null;
  status: string;
  currency: string;
  /** Raw ids — pre-fill the Edit Expense sheet. */
  categoryId: string;
  paymentMethodId: string;
  storefrontId: string | null;
  paidBy: string | null;
  /** Set for an expense another action created (a purchase's shipping cost, a delivery cost). */
  sourceType: string | null;
  /** "approved" (counts), "pending" (waiting for Approvals → Approve) or "rejected" — custom profile
   * feature "expenseApprovals". */
  approvalStatus: string;
  approvalNote: string | null;
};

/** Expense is a flat single-payment record with no line items or payment history (unlike Sale/
 * Purchase) — so unlike those, there's no separate "view more" fetch: this list item already
 * carries everything the detail view needs, the modal just renders the row already in hand. No PDF/
 * download/share capability exists for Expenses either (same as Purchases). */
export async function listExpenses(session: MobileSession, locationId: string | null): Promise<MobileExpenseListItem[]> {
  return expenseItems(session, {
    status: "active",
    // General expenses (no storefront) always count regardless of the active filter, matching
    // DESKTOP's own established convention (findExpenseTotalCentsInRange).
    ...(locationId ? { OR: [{ storefrontId: locationId }, { storefrontId: null }] } : {}),
  });
}

/** One expense, e.g. opened from the Approvals tab's Decision History (same visibility as the list). */
export async function getExpense(session: MobileSession, expenseId: string): Promise<MobileExpenseListItem> {
  const [item] = await expenseItems(session, { id: expenseId });
  if (!item) throw new NotFoundError("Expense not found");
  return item;
}

async function expenseItems(session: MobileSession, where: Prisma.ExpenseWhereInput): Promise<MobileExpenseListItem[]> {
  const { tenantId } = session;
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { currency: true } });

  return withTenantContext(tenantId, async (tx) => {
    const own = await ownExpensesOnly(tx, tenantId, session);
    const expenses = await tx.expense.findMany({
      where: { tenantId, ...(own ? { createdBy: own } : {}), ...where },
      orderBy: { expenseDate: "desc" },
      take: 200,
    });

    const categoryIds = [...new Set(expenses.map((e) => e.categoryId))];
    const paymentMethodIds = [...new Set(expenses.map((e) => e.paymentMethodId))];
    const [categories, paymentMethods, locations] = await Promise.all([
      tx.expenseCategory.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } }),
      tx.paymentMethod.findMany({ where: { id: { in: paymentMethodIds } }, select: { id: true, name: true } }),
      tx.location.findMany({ where: { tenantId }, select: { id: true, locationName: true } }),
    ]);
    const categoryNameById = new Map(categories.map((c) => [c.id, c.name]));
    const paymentMethodNameById = new Map(paymentMethods.map((p) => [p.id, p.name]));
    const locationNameById = new Map(locations.map((l) => [l.id, l.locationName]));

    return expenses.map((expense) => ({
      id: expense.id,
      expenseNumber: expense.expenseNumber,
      expenseDate: expense.expenseDate,
      categoryName: categoryNameById.get(expense.categoryId) ?? "—",
      amountCents: expense.amountCents,
      paymentMethodName: paymentMethodNameById.get(expense.paymentMethodId) ?? null,
      locationName: expense.storefrontId ? (locationNameById.get(expense.storefrontId) ?? "—") : "General",
      reference: expense.reference,
      description: expense.description,
      serviceProvider: expense.serviceProvider,
      borrowedBeforeCents: expense.borrowedBeforeCents,
      amountAfterCents: expense.amountAfterCents,
      paymentMessage: expense.paymentMessage,
      status: expense.status,
      currency: tenant.currency,
      categoryId: expense.categoryId,
      paymentMethodId: expense.paymentMethodId,
      storefrontId: expense.storefrontId,
      paidBy: expense.paidBy,
      sourceType: expense.sourceType,
      approvalStatus: expense.approvalStatus,
      approvalNote: expense.approvalNote,
    }));
  });
}

// ---------------------------------------------------------------------------------------------
// Write actions — DESKTOP's own expense-service.ts createExpense / updateExpense / archiveExpense,
// same validation (category, storefront, active payment method + required reference, branch scope).
// Rows land in DESKTOP's exact shape, stamped deviceId "owner-app" with fresh localUpdatedAt AND
// syncedAt so DESKTOP's pull sees the change; expenses are conflict-aware on DESKTOP. A synced
// expense is never hard-deleted (DESKTOP's own rule) — "delete" here is always an archive.
// ---------------------------------------------------------------------------------------------

/** DESKTOP's generateExpenseNumber ("EXP", 6 digits) — "EXP-M3-000012" vs "EXP-D1-…". */
const EXPENSE_PREFIX = "EXP";
const EXPENSE_DIGITS = 6;

export type MobileExpenseCategory = { id: string; name: string };

export async function listExpenseCategories(tenantId: string): Promise<MobileExpenseCategory[]> {
  return withTenantContext(tenantId, (tx) =>
    tx.expenseCategory.findMany({ where: { tenantId, status: "active" }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  );
}

export async function createExpenseCategory(tenantId: string, input: unknown): Promise<MobileExpenseCategory> {
  const { name } = mobileCreateExpenseCategorySchema.parse(input);
  const now = new Date();
  return withTenantContext(tenantId, async (tx) => {
    // expense_categories reconcile by name across devices (sync NATURAL_KEY_FIELDS) — a duplicate
    // name would just be merged into the existing one anyway, so refuse it up front.
    const duplicate = await tx.expenseCategory.findFirst({
      where: { tenantId, name: { equals: name, mode: "insensitive" } },
      select: { id: true },
    });
    if (duplicate) throw new ConflictError(`An expense category named "${name}" already exists`);
    return tx.expenseCategory.create({
      data: {
        id: `expense_category_${randomUUID()}`,
        tenantId,
        deviceId: OWNER_APP_DEVICE_ID,
        name,
        description: null,
        status: "active",
        localCreatedAt: now,
        localUpdatedAt: now,
      },
      select: { id: true, name: true },
    });
  });
}

/** DESKTOP's assertCategoryExists + assertStorefrontBelongsToTenant + assertValidPaymentMethod +
 * assertExpenseStorefrontAssignmentAllowed, in one place. */
async function validateExpenseInput(
  tx: Prisma.TransactionClient,
  tenantId: string,
  parsed: MobileExpenseInput,
  branchScope: string | null,
): Promise<void> {
  const [category, storefront, method] = await Promise.all([
    tx.expenseCategory.findUnique({ where: { id: parsed.categoryId }, select: { tenantId: true } }),
    tx.location.findUnique({ where: { id: parsed.storefrontId }, select: { tenantId: true } }),
    tx.paymentMethod.findUnique({ where: { id: parsed.paymentMethodId } }),
  ]);
  if (!category || category.tenantId !== tenantId) throw new NotFoundError("Expense category not found");
  if (!storefront || storefront.tenantId !== tenantId) throw new NotFoundError("Selected storefront was not found");
  if (branchScope && parsed.storefrontId !== branchScope) throw new HttpError(403, "You can only record expenses for your own storefront");
  if (!method || method.tenantId !== tenantId) throw new NotFoundError("Payment method not found");
  if (!method.isActive) throw new HttpError(400, `"${method.name}" is not active`);
  if (method.requiresReference && !parsed.reference) throw new HttpError(400, `${method.name} requires a transaction/reference number`);
}

async function loadActorScope(tx: Prisma.TransactionClient, session: MobileSession) {
  const actor = await tx.employee.findUniqueOrThrow({ where: { id: session.employeeId } });
  return {
    id: actor.id,
    // Same "First Last" DESKTOP's ExpenseFormModal records as Paid By.
    fullName: `${actor.firstName} ${actor.lastName}`.trim(),
    branchScope: session.isSuperAdmin ? null : actor.branchId,
    /** Assigned location, Super Admins included — they work AT it, like Checkout. */
    assignedLocationId: actor.branchId,
    mobileDeviceSequence: actor.mobileDeviceSequence,
  };
}

/** Someone assigned to a STOREFRONT (Super Admins included) books expenses there only — the same
 * fixed Storefront the app shows. Assigned to the Main Store (expenses never go there) = no limit. */
async function assertAssignedStorefront(tx: Prisma.TransactionClient, assignedLocationId: string | null, storefrontId: string): Promise<void> {
  if (!assignedLocationId || assignedLocationId === storefrontId) return;
  const assigned = await tx.location.findUnique({ where: { id: assignedLocationId }, select: { locationType: true } });
  if (assigned && assigned.locationType !== "distribution_center" && assigned.locationType !== "warehouse") {
    throw new HttpError(403, "Expenses can only be recorded for your own storefront");
  }
}

async function loadExpense(tx: Prisma.TransactionClient, tenantId: string, expenseId: string, branchScope: string | null) {
  const expense = await tx.expense.findUnique({ where: { id: expenseId } });
  if (!expense || expense.tenantId !== tenantId) throw new NotFoundError("Expense not found");
  if (branchScope && expense.storefrontId !== branchScope) throw new HttpError(403, "You can only manage expenses for your own storefront");
  return expense;
}

/** With custom profile feature "expenseApprovals", an expense recorded or changed by someone who
 * can't approve expenses (Approvals → Approve) waits for approval. */
/** Approvals → Approve (or a Super Admin): the people who may decide expenses and attach their payment message. */
function mayApproveExpenses(session: MobileSession): boolean {
  return session.isSuperAdmin || (session.permissions?.approvals?.includes("approve") ?? false);
}

async function needsApproval(tx: Prisma.TransactionClient, tenantId: string, session: MobileSession): Promise<boolean> {
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { customProfiles: true } });
  if (!hasProfileFeature(tenant.customProfiles, "expenseApprovals")) return false;
  return !mayApproveExpenses(session);
}

/** The same people see (and change) only the expenses they recorded: the employee id to filter on,
 * or null for everyone else. Mirrors DESKTOP's expense-service.ts ownExpensesOnly. */
async function ownExpensesOnly(tx: Prisma.TransactionClient, tenantId: string, session: MobileSession): Promise<string | null> {
  return (await needsApproval(tx, tenantId, session)) ? session.employeeId : null;
}

async function assertOwnExpense(tx: Prisma.TransactionClient, session: MobileSession, createdBy: string | null): Promise<void> {
  const own = await ownExpensesOnly(tx, session.tenantId, session);
  if (own && createdBy !== own) throw new HttpError(403, "You can only change expenses you recorded");
}

/** "🟠 EXPENSE TO APPROVE" to everyone who can approve, for expenses that just became pending —
 * recorded on a phone, or pushed by a desktop (sync-service.ts). Never throws; after commit. */
export function notifyPendingExpenses(tenantId: string, expenseIds: string[]): void {
  if (expenseIds.length === 0 || !pushConfigured()) return;
  void withTenantContext(tenantId, async (tx) => {
    const expenses = await tx.expense.findMany({ where: { id: { in: expenseIds }, approvalStatus: "pending" } });
    if (expenses.length === 0) return;
    const [approvers, tenant, categories] = await Promise.all([
      employeesAllowed(tx, tenantId, "approvals", "approve"),
      tx.tenant.findUnique({ where: { id: tenantId }, select: { currency: true } }),
      tx.expenseCategory.findMany({ where: { id: { in: expenses.map((e) => e.categoryId) } }, select: { id: true, name: true } }),
    ]);
    const categoryName = new Map(categories.map((c) => [c.id, c.name]));
    for (const expense of expenses) {
      notifyEmployees(tenantId, approvers, {
        title: `🟠 EXPENSE TO APPROVE · ${expense.expenseNumber}`,
        body: `${tenant?.currency ?? "KES"} ${(expense.amountCents / 100).toLocaleString("en-KE")} · ${categoryName.get(expense.categoryId) ?? "Expense"}${expense.paidBy ? ` · by ${expense.paidBy}` : ""} · Tap to approve`,
        tag: `expense-${expense.id}`,
        url: "/?tab=approvals",
      });
    }
  }).catch((err) => console.error("[push] expense notify failed", err instanceof Error ? err.message : err));
}

/** Approves or rejects an expense waiting for approval — once: a conditional update, so a second
 * decision (another phone, a desktop) is told it was already decided. */
export async function decideExpense(
  session: MobileSession,
  expenseId: string,
  decision: "approved" | "rejected",
  note: string | undefined,
  paymentMessage?: string,
): Promise<{ id: string }> {
  if (decision === "rejected" && !note?.trim()) throw new HttpError(400, "Give a reason for rejecting it");
  return withTenantContext(session.tenantId, async (tx) => {
    const existing = await tx.expense.findUnique({ where: { id: expenseId }, select: { tenantId: true, approvalStatus: true } });
    if (!existing || existing.tenantId !== session.tenantId) throw new NotFoundError("Expense not found");
    const actor = await tx.employee.findUniqueOrThrow({ where: { id: session.employeeId }, select: { firstName: true, lastName: true } });
    const now = new Date();
    const decided = await tx.expense.updateMany({
      where: { id: expenseId, approvalStatus: "pending" },
      data: {
        approvalStatus: decision,
        approvalDecidedBy: `${actor.firstName} ${actor.lastName}`.trim(),
        approvalDecidedAt: now.toISOString(),
        approvalNote: note?.trim() || null,
        // Attached when approving (custom profile feature "expenseAdvanceFields"); blank keeps any already there.
        ...(decision === "approved" && paymentMessage?.trim() ? { paymentMessage: paymentMessage.trim().slice(0, 2000) } : {}),
        deviceId: OWNER_APP_DEVICE_ID,
        localUpdatedAt: now,
        syncedAt: now,
      },
    });
    if (decided.count === 0) throw new HttpError(409, `This expense is already ${existing.approvalStatus}.`);
    return { id: expenseId };
  });
}

export async function createExpense(session: MobileSession, input: unknown): Promise<{ id: string; expenseNumber: string }> {
  const parsed = mobileCreateExpenseSchema.parse(input);
  let pending = false;
  const expenseId = parsed.id.startsWith("expense_") ? parsed.id : `expense_${parsed.id}`;
  const now = new Date();
  const { tenantId } = session;

  return withTenantContext(tenantId, async (tx) => {
    const existing = await tx.expense.findUnique({ where: { id: expenseId }, select: { id: true, expenseNumber: true } });
    if (existing) return existing;

    const actor = await loadActorScope(tx, session);
    await validateExpenseInput(tx, tenantId, parsed, actor.branchScope);
    await requireServiceProvider(tx, tenantId, parsed.serviceProvider);
    await assertAssignedStorefront(tx, actor.assignedLocationId, parsed.storefrontId);
    const sequence = await ensureEmployeeMobileSequence(tx, tenantId, actor.id, actor.mobileDeviceSequence);
    const expenseNumber = await mintMobileDocumentNumber(tx, tenantId, sequence, EXPENSE_PREFIX, EXPENSE_DIGITS);

    await tx.expense.create({
      data: {
        id: expenseId,
        tenantId,
        deviceId: OWNER_APP_DEVICE_ID,
        kind: "general",
        expenseNumber,
        expenseDate: parsed.expenseDate,
        categoryId: parsed.categoryId,
        amountCents: parsed.amountCents,
        // Always whoever records it — never typed, same as DESKTOP (whatever the client sends is ignored).
        paidBy: actor.fullName || null,
        createdBy: actor.id,
        paymentMethodId: parsed.paymentMethodId,
        storefrontId: parsed.storefrontId,
        reference: parsed.reference,
        description: parsed.description,
        serviceProvider: parsed.serviceProvider,
        borrowedBeforeCents: parsed.borrowedBeforeCents ?? null,
        amountAfterCents: parsed.amountAfterCents ?? null,
        paymentMessage: mayApproveExpenses(session) ? (parsed.paymentMessage ?? null) : null,
        status: "active",
        isRecurring: false,
        approvalStatus: (await needsApproval(tx, tenantId, session)) ? "pending" : "approved",
        localCreatedAt: now,
        localUpdatedAt: now,
      },
    });
    pending = (await tx.expense.findUnique({ where: { id: expenseId }, select: { approvalStatus: true } }))?.approvalStatus === "pending";
    return { id: expenseId, expenseNumber };
  }).then((result) => {
    if (pending) notifyPendingExpenses(tenantId, [expenseId]);
    return result;
  });
}

/** Custom profile feature "expenseServiceProvider": a hand-recorded expense names who was paid. */
async function requireServiceProvider(tx: Prisma.TransactionClient, tenantId: string, serviceProvider: string | null | undefined): Promise<void> {
  if (serviceProvider?.trim()) return;
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  if (hasProfileFeature(tenant?.customProfiles, "expenseServiceProvider")) throw new HttpError(400, "Enter the service provider (who was paid)");
}

export async function updateExpense(session: MobileSession, expenseId: string, input: unknown): Promise<{ id: string }> {
  const parsed = mobileExpenseInputSchema.parse(input);
  const now = new Date();
  const { tenantId } = session;
  let changedByNonApprover = false;

  return withTenantContext(tenantId, async (tx) => {
    const actor = await loadActorScope(tx, session);
    const existing = await loadExpense(tx, tenantId, expenseId, actor.branchScope);
    await assertOwnExpense(tx, session, existing.createdBy);
    if (existing.status === "archived") throw new HttpError(400, "Archived expenses can't be edited — restore it first");
    changedByNonApprover = existing.kind === "general" && (await needsApproval(tx, tenantId, session));
    await validateExpenseInput(tx, tenantId, parsed, actor.branchScope);
    await requireServiceProvider(tx, tenantId, parsed.serviceProvider);
    // An expense never moves storefront when the editor works at a fixed one.
    if (parsed.storefrontId !== existing.storefrontId) await assertAssignedStorefront(tx, actor.assignedLocationId, parsed.storefrontId);

    await tx.expense.update({
      where: { id: expenseId },
      data: {
        expenseDate: parsed.expenseDate,
        categoryId: parsed.categoryId,
        amountCents: parsed.amountCents,
        // Paid By is left as originally recorded — editing later isn't making the payment (DESKTOP).
        paymentMethodId: parsed.paymentMethodId,
        storefrontId: parsed.storefrontId,
        reference: parsed.reference,
        description: parsed.description,
        serviceProvider: parsed.serviceProvider,
        ...(parsed.borrowedBeforeCents !== undefined ? { borrowedBeforeCents: parsed.borrowedBeforeCents } : {}),
        ...(parsed.amountAfterCents !== undefined ? { amountAfterCents: parsed.amountAfterCents } : {}),
        // The payment message is an approver's: anyone else's edit leaves it as it is.
        ...(parsed.paymentMessage !== undefined && mayApproveExpenses(session) ? { paymentMessage: parsed.paymentMessage } : {}),
        // Changed by someone who can't approve: it waits for approval again (custom profile feature).
        ...(changedByNonApprover ? { approvalStatus: "pending", approvalDecidedBy: null, approvalDecidedAt: null, approvalNote: null } : {}),
        deviceId: OWNER_APP_DEVICE_ID,
        localUpdatedAt: now,
        syncedAt: now,
      },
    });
    return { id: expenseId };
  }).then((result) => {
    if (changedByNonApprover) notifyPendingExpenses(session.tenantId, [expenseId]);
    return result;
  });
}

/** DESKTOP's archiveExpense — the only removal once a record exists in the cloud. */
export async function archiveExpense(session: MobileSession, expenseId: string): Promise<{ id: string }> {
  const now = new Date();
  return withTenantContext(session.tenantId, async (tx) => {
    const actor = await loadActorScope(tx, session);
    const existing = await loadExpense(tx, session.tenantId, expenseId, actor.branchScope);
    await assertOwnExpense(tx, session, existing.createdBy);
    await tx.expense.update({
      where: { id: expenseId },
      data: { status: "archived", deviceId: OWNER_APP_DEVICE_ID, localUpdatedAt: now, syncedAt: now },
    });
    return { id: expenseId };
  });
}
