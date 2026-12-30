import { expenseOccurredAt, expensesByApproval } from "../lib/expense-dates.js";
import { refundOfReturn } from "../lib/invoice-credit.js";
import { mpesaStatusOf } from "./mpesa-verification-service.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import { isWithholdingPayment } from "../lib/withholding-vat.js";

export type MobileTransactionDirection = "in" | "out";
export type MobileTransactionSourceType = "sale" | "sale_return" | "purchase" | "expense" | "salary";
export type MobileTransactionPartyLabel = "Customer" | "Supplier" | "Employee" | "For";

export type MobileTransactionRow = {
  id: string;
  transactionCode: string;
  /** Only on an M-Pesa money-in row with verification in play; absent/null shows nothing. */
  mpesaVerification?: "verified" | "unverified" | null;
  occurredAt: string;
  locationName: string;
  paymentMethodName: string | null;
  processedByName: string;
  partyName: string | null;
  partyLabel: MobileTransactionPartyLabel;
  sourceType: MobileTransactionSourceType;
  direction: MobileTransactionDirection;
  amountCents: number;
  status: "complete" | "failed";
  currency: string;
};

type RawSalePayment = {
  id: string;
  paymentMethodId?: string;
  paymentMethodName: string;
  reference: string | null;
  receivedBy?: string;
  receivedByName: string;
  receivedAt: string;
  amountCents: number;
};

type RawPurchasePayment = {
  id: string;
  paymentMethodName: string;
  reference: string | null;
  paidBy?: string;
  paidByName: string;
  paidAt: string;
  amountCents: number;
};

type RawSaleReturnItem = {
  quantity: number;
  /** unit_price x returned_quantity — a partial return only ever carries the units sent back. */
  lineTotalCents: number;
};

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * Every actual money-movement event across the whole business, not just sales — money IN (sales/
 * invoice payments) and money OUT (purchase payments, expenses, salary payouts), each flagged with
 * a `direction`. Ports DESKTOP's own getPaymentTransactions (report-service.ts), widened the same
 * way.
 *
 * Actor-scoped like DESKTOP: a Super Admin sees the whole business; anyone else sees only the rows
 * they personally handled (their own sale/invoice payments and purchase payments) — so a Cashier
 * using the app can't see the owner's supplier payments. Client request. Expenses and salary payouts
 * are dropped entirely for a non-Super-Admin: Postgres doesn't carry who recorded them (a Phase-1
 * sync gap — see the Expense model comment), so there's no actor to scope them by, and showing them
 * to everyone is exactly what this change is closing.
 *
 * Scans the 300 most recent qualifying rows PER SOURCE (not 200 final rows, since one invoice/
 * purchase can expand into several payment rows) — same recency-cap philosophy as
 * listSales/listInvoices, not real pagination.
 */
export async function listTransactions(
  tenantId: string,
  locationId: string | null,
  viewer: { employeeId: string; isSuperAdmin: boolean }
): Promise<MobileTransactionRow[]> {
  const { employeeId: viewerEmployeeId, isSuperAdmin } = viewer;
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { currency: true, customProfiles: true } });
  // With expenseApprovals an approved expense shows on the day it was approved (lib/expense-dates.ts).
  const expensesOnApproval = expensesByApproval(tenant.customProfiles);
  const currency = tenant.currency;

  return withTenantContext(tenantId, async (tx) => {
    const [locations, employees, paymentMethods] = await Promise.all([
      tx.location.findMany({ where: { tenantId }, select: { id: true, locationName: true } }),
      tx.employee.findMany({ where: { tenantId }, select: { id: true, firstName: true, lastName: true, branchId: true } }),
      tx.paymentMethod.findMany({ where: { tenantId }, select: { id: true, name: true } }),
    ]);
    const locationNameById = new Map(locations.map((l) => [l.id, l.locationName]));
    const employeeNameById = new Map(employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]));
    const employeeBranchById = new Map(employees.map((e) => [e.id, e.branchId]));
    const paymentMethodNameById = new Map(paymentMethods.map((p) => [p.id, p.name]));

    const rows: MobileTransactionRow[] = [];

    // Money IN — sales/invoice payments.
    const sales = await tx.sale.findMany({
      where: {
        tenantId,
        saleStatus: "completed",
        transactionType: { in: ["retail_sale", "wholesale_sale", "invoice"] },
        OR: [{ invoiceNumber: null }, { amountPaidCents: { gt: 0 } }],
        ...(locationId ? { locationId } : {}),
      },
      // Most recently changed first, not newest sale date: a payment today on an old invoice (or a
      // balance brought forward dated years back) must still make the list.
      orderBy: { localUpdatedAt: "desc" },
      take: 300,
    });
    const [voids, customers] = await Promise.all([
      tx.saleVoid.findMany({ where: { tenantId, saleId: { in: sales.map((s) => s.id) }, status: "approved" }, select: { saleId: true } }),
      tx.customer.findMany({ where: { tenantId }, select: { id: true, name: true } }),
    ]);
    const voidedSaleIds = new Set(voids.map((v) => v.saleId));
    const customerNameById = new Map(customers.map((c) => [c.id, c.name]));

    for (const sale of sales) {
      const status: "complete" | "failed" = sale.paymentStatus === "cancelled" || voidedSaleIds.has(sale.id) ? "failed" : "complete";
      const locationName = locationNameById.get(sale.locationId) ?? "—";
      // "Walk-in - Scott" when a walk-in label was given at Checkout — see DESKTOP's own
      // walkInAwareCustomerName (sale-repository.ts) for the full reasoning.
      const realCustomerName = sale.customerId ? (customerNameById.get(sale.customerId) ?? null) : null;
      const partyName = realCustomerName ?? (sale.walkInName ? `Walk-in - ${sale.walkInName}` : "Walk-in customer");

      if (sale.invoiceNumber !== null) {
        for (const payment of asArray<RawSalePayment>(sale.payments)) {
          // Withholding VAT is no money moving (lib/withholding-vat.ts).
          if (isWithholdingPayment(payment)) continue;
          if (!isSuperAdmin && payment.receivedBy !== viewerEmployeeId) continue;
          rows.push({
            id: `${sale.id}:${payment.id}`,
            transactionCode: payment.reference ?? sale.invoiceNumber,
            mpesaVerification: mpesaStatusOf(sale.mpesaVerifications, payment.reference),
            occurredAt: payment.receivedAt,
            locationName,
            paymentMethodName: payment.paymentMethodName,
            processedByName: payment.receivedByName,
            partyName,
            partyLabel: "Customer",
            sourceType: "sale",
            direction: "in",
            amountCents: payment.amountCents,
            status,
            currency,
          });
        }
      } else {
        if (!isSuperAdmin && sale.employeeId !== viewerEmployeeId) continue;
        rows.push({
          id: sale.id,
          transactionCode: sale.paymentReference ?? sale.receiptNumber ?? sale.id,
          mpesaVerification: mpesaStatusOf(sale.mpesaVerifications, sale.paymentReference),
          occurredAt: (sale.completedAt ?? sale.localCreatedAt).toISOString(),
          locationName,
          paymentMethodName: sale.paymentMethodId ? (paymentMethodNameById.get(sale.paymentMethodId) ?? null) : null,
          processedByName: employeeNameById.get(sale.employeeId) ?? "—",
          partyName,
          partyLabel: "Customer",
          sourceType: "sale",
          direction: "in",
          amountCents: sale.grandTotalCents,
          status,
          currency,
        });
      }
    }

    // Money OUT — approved sale returns, one row each, dated by approval, for the value of the goods
    // actually sent back (each return item's lineTotalCents is unit_price x returned_quantity, so a
    // partial return only counts those units). Mirrors DESKTOP's getPaymentTransactions; the Sales
    // Report already nets these out of revenue, this makes the ledger reconcile too. Actor-scoped by
    // the ORIGINAL sale's employee, like the sale rows above.
    const approvedReturns = await tx.saleReturn.findMany({
      where: { tenantId, status: "approved" },
      orderBy: { approvedAt: "desc" },
      take: 300,
      select: { id: true, saleId: true, approvedAt: true, items: true, refundCents: true },
    });
    const returnSaleIds = [...new Set(approvedReturns.map((r) => r.saleId))];
    const returnSales =
      returnSaleIds.length > 0
        ? await tx.sale.findMany({
            where: { tenantId, id: { in: returnSaleIds } },
            select: {
              id: true,
              locationId: true,
              employeeId: true,
              customerId: true,
              paymentMethodId: true,
              receiptNumber: true,
              invoiceNumber: true,
              walkInName: true,
            },
          })
        : [];
    const returnSaleById = new Map(returnSales.map((s) => [s.id, s]));
    for (const ret of approvedReturns) {
      const sale = returnSaleById.get(ret.saleId);
      if (!sale) continue;
      if (locationId && sale.locationId !== locationId) continue;
      if (!isSuperAdmin && sale.employeeId !== viewerEmployeeId) continue;
      // Money actually paid back: an invoice credit note reduces what's owed first (lib/invoice-credit.ts).
      const amountCents = refundOfReturn(ret);
      if (amountCents <= 0) continue;
      const realCustomerName = sale.customerId ? (customerNameById.get(sale.customerId) ?? null) : null;
      rows.push({
        id: `return:${ret.id}`,
        transactionCode: sale.invoiceNumber ?? sale.receiptNumber ?? ret.id,
        occurredAt: (ret.approvedAt ?? new Date()).toISOString(),
        locationName: locationNameById.get(sale.locationId) ?? "—",
        paymentMethodName: sale.paymentMethodId ? (paymentMethodNameById.get(sale.paymentMethodId) ?? null) : null,
        processedByName: employeeNameById.get(sale.employeeId) ?? "—",
        partyName: realCustomerName ?? (sale.walkInName ? `Walk-in - ${sale.walkInName}` : "Walk-in customer"),
        partyLabel: "Customer",
        sourceType: "sale_return",
        direction: "out",
        amountCents,
        status: "complete",
        currency,
      });
    }

    // Money OUT — purchase payments.
    const purchases = await tx.purchase.findMany({
      where: { tenantId, status: { not: "cancelled" }, amountPaidCents: { gt: 0 }, ...(locationId ? { locationId } : {}) },
      orderBy: { localCreatedAt: "desc" },
      take: 300,
    });
    const supplierIds = [...new Set(purchases.map((p) => p.supplierId))];
    const suppliers = await tx.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, businessName: true } });
    const supplierNameById = new Map(suppliers.map((s) => [s.id, s.businessName]));

    for (const purchase of purchases) {
      const locationName = locationNameById.get(purchase.locationId) ?? "—";
      const supplierName = supplierNameById.get(purchase.supplierId) ?? "—";
      for (const payment of asArray<RawPurchasePayment>(purchase.payments)) {
        if (!isSuperAdmin && payment.paidBy !== viewerEmployeeId) continue;
        rows.push({
          id: `${purchase.id}:${payment.id}`,
          transactionCode: payment.reference ?? purchase.purchaseNumber,
          occurredAt: payment.paidAt,
          locationName,
          paymentMethodName: payment.paymentMethodName,
          processedByName: payment.paidByName,
          partyName: supplierName,
          partyLabel: "Supplier",
          sourceType: "purchase",
          direction: "out",
          amountCents: payment.amountCents,
          status: "complete",
          currency,
        });
      }
    }

    // Money OUT — expenses and salary payouts. Neither carries a synced "who recorded this"
    // employee id on Postgres, so there's no actor to scope them by — a non-Super-Admin just
    // doesn't get them at all (client request: cashiers shouldn't see the owner's outgoings here).
    if (isSuperAdmin) {
    // Money OUT — expenses (single flat payment each, unlike Sale/Purchase).
    const expenses = await tx.expense.findMany({
      where: {
        tenantId,
        status: "active",
        approvalStatus: "approved",
        ...(locationId ? { OR: [{ storefrontId: locationId }, { storefrontId: null }] } : {}),
      },
      orderBy: { expenseDate: "desc" },
      take: 300,
    });
    const categoryIds = [...new Set(expenses.map((e) => e.categoryId))];
    const categories = await tx.expenseCategory.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } });
    const categoryNameById = new Map(categories.map((c) => [c.id, c.name]));

    for (const expense of expenses) {
      const description = expense.description?.trim();
      rows.push({
        id: expense.id,
        transactionCode: expense.reference ?? expense.expenseNumber,
        occurredAt: expenseOccurredAt(expensesOnApproval, expense),
        locationName: expense.storefrontId ? (locationNameById.get(expense.storefrontId) ?? "—") : "General",
        paymentMethodName: paymentMethodNameById.get(expense.paymentMethodId) ?? null,
        // Expense.createdBy isn't synced to Postgres (a deliberate Phase-1 gap — see the model's own
        // schema comment) — DESKTOP can show who recorded it locally, the Owner App can't.
        processedByName: "—",
        partyName: description || (categoryNameById.get(expense.categoryId) ?? null),
        partyLabel: "For",
        sourceType: "expense",
        direction: "out",
        amountCents: expense.amountCents,
        status: "complete",
        currency,
      });
    }

    // Money OUT — salary payouts (single flat payment each). Branch scoping is only approximate,
    // via the PAID employee's own assigned branch — salaries have no location column of their own,
    // same convention DESKTOP's own report-repository.ts uses.
    const salaries = await tx.salary.findMany({
      where: { tenantId, status: { in: ["active", "voided"] } },
      orderBy: { localCreatedAt: "desc" },
      take: 300,
    });
    for (const salary of salaries) {
      const employeeBranchId = employeeBranchById.get(salary.employeeId) ?? null;
      if (locationId && employeeBranchId !== locationId) continue;
      rows.push({
        id: salary.id,
        transactionCode: salary.paymentReference ?? salary.payslipNumber,
        occurredAt: salary.localCreatedAt.toISOString(),
        locationName: employeeBranchId ? (locationNameById.get(employeeBranchId) ?? "Unassigned") : "Unassigned",
        paymentMethodName: salary.paymentMethodId ? (paymentMethodNameById.get(salary.paymentMethodId) ?? null) : null,
        processedByName: "Payroll",
        partyName: employeeNameById.get(salary.employeeId) ?? "—",
        partyLabel: "Employee",
        sourceType: "salary",
        direction: "out",
        amountCents: salary.netPayCents,
        status: salary.status === "voided" ? "failed" : "complete",
        currency,
      });
    }
    } // end if (isSuperAdmin) — expenses + salaries

    return rows.sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime()).slice(0, 200);
  });
}
