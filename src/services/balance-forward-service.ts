import { z } from "zod";
import { HttpError, NotFoundError } from "../lib/http-error.js";
import { ensureEmployeeMobileSequence, mintMobileDocumentNumber } from "../lib/mobile-numbering.js";
import { assertMayUseCustomer } from "../lib/own-records.js";
import { rolePermissions } from "../lib/role-defaults.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { OWNER_APP_DEVICE_ID } from "./mobile-checkout-service.js";
import { isStorefrontLocationType } from "./mobile-sales-service.js";

/**
 * A customer's balance brought forward — what they owed in the business's old system before it
 * moved to Blue Ledger (or any later correction upwards). It's an unpaid invoice (Sale with
 * isBalanceForward) so it shows in the customer's balance, statement, debtors and Collect Payment,
 * and is paid like any invoice — but it was never a sale: no items, no stock, and every revenue,
 * sales and profit figure leaves it out (SERVER and DESKTOP both filter isBalanceForward).
 * Needs Customers → Edit. Idempotent on the client-minted id.
 */
const balanceForwardSchema = z.object({
  id: z.string().trim().min(1),
  amountCents: z.coerce.number().int().min(1, "Enter an amount above zero").max(100_000_000_000, "Amount is too large"),
  /** The date the old balance stood at (YYYY-MM-DD); also its due date unless dueDate is given. */
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the date"),
  /** When it falls due, if later than asOfDate (e.g. the old invoice's credit days). */
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().trim().max(500).optional().default(""),
});

const BALANCE_FORWARD_PREFIX = "BBF";
const BALANCE_FORWARD_DIGITS = 6;
const REPEAT_ADJUSTMENT_MS = 2 * 60_000;

export async function createBalanceForward(
  tenantId: string,
  employeeId: string,
  customerId: string,
  input: unknown,
): Promise<{ id: string; invoiceNumber: string }> {
  const parsed = balanceForwardSchema.parse(input);
  const saleId = parsed.id.startsWith("sale_") ? parsed.id : `sale_${parsed.id}`;

  return withTenantContext(tenantId, async (tx) => {
    const existing = await tx.sale.findUnique({ where: { id: saleId }, select: { id: true, invoiceNumber: true } });
    if (existing) return { id: existing.id, invoiceNumber: existing.invoiceNumber ?? "" };

    const employee = await tx.employee.findUnique({ where: { id: employeeId } });
    if (!employee || employee.status !== "active") throw new HttpError(403, "This account is no longer active. Contact your Super Admin.");
    const role = employee.roleId ? await tx.role.findUnique({ where: { id: employee.roleId } }) : null;
    const canEdit = (role?.isSuperAdmin ?? false) || (rolePermissions(role?.permissionsJson, role?.roleName).customers?.includes("edit") ?? false);
    if (!canEdit) throw new HttpError(403, "You need Customers → Edit to adjust a customer's balance");

    const customer = await tx.customer.findUnique({ where: { id: customerId } });
    if (!customer || customer.tenantId !== tenantId) throw new NotFoundError("Customer not found");
    // One adjustment per customer at a time (four server copies), then: the same amount added to
    // this customer within two minutes is that one clicked again (an older desktop mints a new id
    // per click), never a second balance.
    await tx.$executeRaw`SELECT 1 FROM "customers" WHERE "id" = ${customerId} FOR UPDATE`;
    const repeat = await tx.sale.findFirst({
      where: {
        tenantId,
        customerId,
        isBalanceForward: true,
        grandTotalCents: parsed.amountCents,
        paymentStatus: { not: "cancelled" },
        localCreatedAt: { gte: new Date(Date.now() - REPEAT_ADJUSTMENT_MS) },
      },
      select: { id: true, invoiceNumber: true },
    });
    if (repeat) return { id: repeat.id, invoiceNumber: repeat.invoiceNumber ?? "" };
    // The desktop route reaches here without the phone's route guard.
    await assertMayUseCustomer(tx, tenantId, { employeeId: employee.id, isSuperAdmin: role?.isSuperAdmin ?? false, permissions: rolePermissions(role?.permissionsJson, role?.roleName) }, customerId);

    // Billed from the employee's own storefront, else the business's first active one (an invoice
    // always belongs to a storefront; this one moves no stock).
    const locations = await tx.location.findMany({ where: { tenantId, status: "active" }, select: { id: true, locationType: true }, orderBy: { locationName: "asc" } });
    const own = locations.find((location) => location.id === employee.branchId && isStorefrontLocationType(location.locationType));
    const location = own ?? locations.find((location) => isStorefrontLocationType(location.locationType));
    if (!location) throw new HttpError(400, "Add a storefront first");

    const sequence = await ensureEmployeeMobileSequence(tx, tenantId, employee.id, employee.mobileDeviceSequence);
    const invoiceNumber = await mintMobileDocumentNumber(tx, tenantId, sequence, BALANCE_FORWARD_PREFIX, BALANCE_FORWARD_DIGITS);
    const now = new Date();
    const asOf = new Date(`${parsed.asOfDate}T12:00:00.000Z`);
    const note = parsed.notes || "Balance brought forward";

    await tx.sale.create({
      data: {
        id: saleId,
        tenantId,
        deviceId: OWNER_APP_DEVICE_ID,
        receiptNumber: null,
        locationId: location.id,
        employeeId: employee.id,
        customerId,
        saleStatus: "completed",
        subtotalCents: parsed.amountCents,
        discountAmountCents: 0,
        taxAmountCents: 0,
        grandTotalCents: parsed.amountCents,
        notes: note,
        completedAt: asOf,
        transactionType: "invoice",
        paymentStatus: "unpaid",
        invoiceNumber,
        invoiceDate: parsed.asOfDate,
        dueDate: parsed.dueDate && parsed.dueDate > parsed.asOfDate ? parsed.dueDate : parsed.asOfDate,
        amountPaidCents: 0,
        balanceDueCents: parsed.amountCents,
        invoiceNotes: note,
        includeTaxBreakdown: false,
        payments: [],
        items: [],
        serviceCharges: [],
        isBalanceForward: true,
        localCreatedAt: now,
        localUpdatedAt: now,
        syncedAt: now,
      },
    });
    return { id: saleId, invoiceNumber };
  });
}
