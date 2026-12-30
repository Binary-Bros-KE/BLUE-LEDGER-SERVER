import { hasProfileFeature } from "../lib/custom-profiles.js";
import type { InvoicePaymentNotice } from "../lib/invoice-payment-notices.js";
import { notifyInvoicePayments } from "./invoice-payment-notification-service.js";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { ConflictError, HttpError, NotFoundError } from "../lib/http-error.js";
import { ensureEmployeeMobileSequence, mintMobileDocumentNumber } from "../lib/mobile-numbering.js";
import { ownCustomersWhere } from "../lib/own-records.js";
import { withTenantContext } from "../lib/tenant-context.js";
import {
  type MobileCreateCustomerInput,
  mobileCollectCustomerPaymentSchema,
  mobileCreateCustomerSchema,
  mobileUpdateCustomerSchema,
} from "../schemas/mobile.js";
import { applyPayment, paymentStorefrontScope } from "./mobile-invoices-service.js";
import { isRepeatPayment } from "../lib/repeat-payment.js";
import { hasWithholding, withholdingVatCents } from "../lib/withholding-vat.js";
import { buildSharedStatement, type SharedStatementResult } from "./share-service.js";

/** Same synthetic deviceId used by every other Owner-App-originated write — see
 * mobile-checkout-service.ts's own doc comment for why. */
const OWNER_APP_DEVICE_ID = "owner-app";

/** Matches DESKTOP's own customer-service.ts prefix exactly ("CUST", 5 digits). */
const CUSTOMER_CODE_PREFIX = "CUST";
const CUSTOMER_CODE_DIGITS = 5;

export type MobileCustomer = {
  id: string;
  name: string;
  phone: string;
  customerCode: string;
  companyName: string | null;
  physicalAddress: string | null;
  salesRegion: string | null;
  /** Default payment terms (custom profile "customerPaymentTerms"): 0 = cash before delivery, else days; null = per order. */
  paymentTermsDays: number | null;
};

/** The Customers tab's list item — MobileCustomer plus what they currently owe. */
export type MobileCustomerWithBalance = MobileCustomer & {
  balanceDueCents: number;
  unpaidInvoiceCount: number;
  /** First names of the salespeople handling them (who created them first, then the others); only
   * with custom profile feature "ownRecordsOnly", where customers belong to salespeople. */
  salesPeople: string[];
  /** null = no credit limit. creditAvailableCents = the limit less unpaid invoices and pay-later
   * orders still waiting for approval (lib/credit-limit.ts counts the same), never below 0. */
  creditLimitCents: number | null;
  creditAvailableCents: number | null;
};

const CUSTOMER_SELECT = { id: true, name: true, phone: true, customerCode: true, companyName: true, physicalAddress: true, salesRegion: true, paymentTermsDays: true } as const;

/** Backs the Owner App's "Generate Statement" customer picker AND the Checkout customer picker AND
 * the Customers tab — one list, same shape, reused everywhere a mobile screen needs "which customer
 * is this" (same convention DESKTOP's own customer.list() IPC handler serves every one of its own
 * equivalent pickers from). */
/** `createdBy`: only that employee's customers (custom profile feature "ownRecordsOnly"). */
export async function listCustomers(tenantId: string, createdBy: string | null = null): Promise<MobileCustomer[]> {
  return withTenantContext(tenantId, async (tx) =>
    tx.customer.findMany({
      where: { tenantId, status: "active", ...(createdBy ? ownCustomersWhere(createdBy) : {}) },
      select: CUSTOMER_SELECT,
      orderBy: { name: "asc" },
    }),
  );
}

/** The fast path for adding a customer mid-checkout — mirrors DESKTOP's own createCustomer
 * (customer-service.ts): name + phone only, customerType hardcoded to "retail", customerCode
 * auto-minted. Phone numbers are unique per business, like DESKTOP's own rule: every desktop has
 * UNIQUE(tenant_id, phone), so a duplicate made here could never land on any desktop, and every
 * invoice for that customer would arrive there without its customer. */
export async function createCustomer(tenantId: string, employeeId: string, input: unknown): Promise<MobileCustomer> {
  const parsed: MobileCreateCustomerInput = mobileCreateCustomerSchema.parse(input);
  const now = new Date();

  return withTenantContext(tenantId, async (tx) => {
    if (parsed.phone) {
      const duplicate = await tx.customer.findFirst({ where: { tenantId, phone: parsed.phone }, select: { name: true } });
      if (duplicate) throw new ConflictError(`Phone ${parsed.phone} is already used by ${duplicate.name}: pick that customer instead`);
    }
    const employee = await tx.employee.findUniqueOrThrow({ where: { id: employeeId } });
    const mobileDeviceSequence = await ensureEmployeeMobileSequence(tx, tenantId, employeeId, employee.mobileDeviceSequence);
    const customerCode = await mintMobileDocumentNumber(tx, tenantId, mobileDeviceSequence, CUSTOMER_CODE_PREFIX, CUSTOMER_CODE_DIGITS);

    return tx.customer.create({
      data: {
        id: `customer_${randomUUID()}`,
        tenantId,
        deviceId: OWNER_APP_DEVICE_ID,
        createdBy: employeeId,
        customerCode,
        customerType: "retail",
        name: parsed.name,
        phone: parsed.phone,
        companyName: parsed.companyName ?? null,
        physicalAddress: parsed.physicalAddress ?? null,
        salesRegion: parsed.salesRegion ?? null,
        status: "active",
        locationId: employee.branchId,
        localCreatedAt: now,
        localUpdatedAt: now,
      },
      select: CUSTOMER_SELECT,
    });
  });
}

/** The owner viewing their own tenant's own customer's statement — a plain authenticated read via
 * the exact same view-model the Share feature renders (buildSharedStatement), not a public-token
 * lookup, same reasoning as mobile-sales-service.ts's getSale. */
export async function getStatement(tenantId: string, customerId: string): Promise<SharedStatementResult | null> {
  return buildSharedStatement(tenantId, customerId);
}

// ---------------------------------------------------------------------------------------------
// Customer debt — what a customer owes is the unpaid balance across their invoices (DESKTOP has no
// separate account balance), computed exactly like DESKTOP's own customer-repository.ts
// reconcileAllCustomerBalances / report-repository.ts findOutstandingDebtors: completed invoices
// not paid/cancelled and not voided, each one's total − paid − approved returns, floored at 0.
// Collecting a payment applies it oldest invoice first, each slice recorded as an ordinary invoice
// payment through mobile-invoices-service.ts's applyPayment — so DESKTOP sees nothing but normal
// invoice payments, no new data shape to sync.
// ---------------------------------------------------------------------------------------------

export type MobileOutstandingInvoice = {
  id: string;
  invoiceNumber: string;
  issuedAt: string;
  dueDate: string | null;
  grandTotalCents: number;
  amountPaidCents: number;
  /** total − paid − approved returns, never below 0 — what's actually still owed on it. */
  outstandingCents: number;
  paymentStatus: string;
  /** The invoice's storefront — branch staff can only collect on their own (applyPayment). */
  locationId: string;
  /** Withholding VAT still to be taken on it (lib/withholding-vat.ts): 0 unless the customer withholds
   * and none has been taken yet. Collect Payment takes it with the invoice's next payment. */
  withholdingCents: number;
};

export type MobileCustomerDebt = {
  customerId: string;
  customerName: string;
  totalDueCents: number;
  /** Of totalDueCents, what the customer will keep as withholding VAT (the rest is the cash due). */
  withholdingDueCents: number;
  invoices: MobileOutstandingInvoice[];
};

/** Every invoice still owing something, oldest first. Optionally scoped to one customer. */
async function findOutstandingInvoices(tx: Prisma.TransactionClient, tenantId: string, customerId?: string) {
  const sales = await tx.sale.findMany({
    where: {
      tenantId,
      ...(customerId ? { customerId } : { customerId: { not: null } }),
      saleStatus: "completed",
      invoiceNumber: { not: null },
      paymentStatus: { notIn: ["paid", "cancelled"] },
    },
    // Oldest document first (Collect Payment pays in this order): by the document's own date, so a
    // carry-over balance (dated when the debt arose, entered later) comes before newer invoices.
    orderBy: [{ completedAt: { sort: "asc", nulls: "last" } }, { localCreatedAt: "asc" }],
  });
  if (sales.length === 0) return [];

  const saleIds = sales.map((s) => s.id);
  const [voids, returns] = await Promise.all([
    tx.saleVoid.findMany({ where: { tenantId, status: "approved", saleId: { in: saleIds } }, select: { saleId: true } }),
    tx.saleReturn.findMany({ where: { tenantId, status: "approved", saleId: { in: saleIds } }, select: { saleId: true, items: true } }),
  ]);
  const voided = new Set(voids.map((v) => v.saleId));
  const returnedBySale = new Map<string, number>();
  for (const r of returns) {
    const items = Array.isArray(r.items) ? (r.items as Array<{ lineTotalCents?: number }>) : [];
    const value = items.reduce((sum, item) => sum + (item.lineTotalCents ?? 0), 0);
    returnedBySale.set(r.saleId, (returnedBySale.get(r.saleId) ?? 0) + value);
  }

  return sales
    .filter((s) => !voided.has(s.id))
    .map((s) => ({
      sale: s,
      outstandingCents: Math.max(0, s.grandTotalCents - s.amountPaidCents - (returnedBySale.get(s.id) ?? 0)),
    }))
    .filter((entry) => entry.outstandingCents > 0);
}

/** Customers tab list — every active customer with what they owe, debtors first. */
export async function listCustomersWithBalances(tenantId: string, createdBy: string | null = null): Promise<MobileCustomerWithBalance[]> {
  return withTenantContext(tenantId, async (tx) => {
    const [customers, outstanding, tenant] = await Promise.all([
      tx.customer.findMany({
        where: { tenantId, status: "active", ...(createdBy ? ownCustomersWhere(createdBy) : {}) },
        select: { ...CUSTOMER_SELECT, createdBy: true, handlerIds: true, creditLimitCents: true },
        orderBy: { name: "asc" },
      }),
      findOutstandingInvoices(tx, tenantId),
      tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } }),
    ]);
    // Pay-later orders still waiting for approval use credit too (lib/credit-limit.ts creditStanding).
    const pendingOrders = await tx.orderRequest.findMany({ where: { tenantId, status: "pending" }, select: { customerId: true, totalCents: true, payload: true } });
    const pendingByCustomer = new Map<string, number>();
    for (const order of pendingOrders) {
      if ((order.payload as { paymentTerms?: { kind?: string } } | null)?.paymentTerms?.kind === "cash_before_delivery") continue;
      pendingByCustomer.set(order.customerId, (pendingByCustomer.get(order.customerId) ?? 0) + order.totalCents);
    }
    const showSalesPeople = hasProfileFeature(tenant?.customProfiles, "ownRecordsOnly");
    const firstNames = showSalesPeople
      ? new Map((await tx.employee.findMany({ where: { tenantId }, select: { id: true, firstName: true } })).map((e) => [e.id, e.firstName.trim()]))
      : new Map<string, string>();
    const salesPeopleOf = (c: { createdBy: string | null; handlerIds: string[] }): string[] =>
      [...new Set([c.createdBy, ...c.handlerIds].filter((id): id is string => Boolean(id)))]
        .map((id) => firstNames.get(id))
        .filter((name): name is string => Boolean(name));
    const dueByCustomer = new Map<string, { cents: number; count: number }>();
    for (const { sale, outstandingCents } of outstanding) {
      const current = dueByCustomer.get(sale.customerId as string) ?? { cents: 0, count: 0 };
      dueByCustomer.set(sale.customerId as string, { cents: current.cents + outstandingCents, count: current.count + 1 });
    }
    return customers
      .map(({ createdBy: _createdBy, handlerIds: _handlerIds, creditLimitCents, ...c }) => ({
        ...c,
        creditLimitCents,
        creditAvailableCents:
          creditLimitCents === null ? null : Math.max(0, creditLimitCents - (dueByCustomer.get(c.id)?.cents ?? 0) - (pendingByCustomer.get(c.id) ?? 0)),
        balanceDueCents: dueByCustomer.get(c.id)?.cents ?? 0,
        unpaidInvoiceCount: dueByCustomer.get(c.id)?.count ?? 0,
        salesPeople: showSalesPeople ? salesPeopleOf({ createdBy: _createdBy, handlerIds: _handlerIds }) : [],
      }))
      .sort((a, b) => b.balanceDueCents - a.balanceDueCents || a.name.localeCompare(b.name));
  });
}

async function loadCustomerDebt(tx: Prisma.TransactionClient, tenantId: string, customerId: string): Promise<MobileCustomerDebt> {
  const customer = await tx.customer.findUnique({ where: { id: customerId }, select: { id: true, tenantId: true, name: true, withholdsVat: true } });
  if (!customer || customer.tenantId !== tenantId) throw new NotFoundError("Customer not found");
  const outstanding = await findOutstandingInvoices(tx, tenantId, customerId);
  const vatRatePercent = customer.withholdsVat
    ? ((await tx.tenant.findUnique({ where: { id: tenantId }, select: { vatRatePercent: true } }))?.vatRatePercent ?? 16)
    : 0;
  const withholdingOf = (sale: { taxAmountCents: number; payments: Prisma.JsonValue; isBalanceForward: boolean }, outstandingCents: number) =>
    customer.withholdsVat && !sale.isBalanceForward && !hasWithholding(sale.payments) ? withholdingVatCents(sale.taxAmountCents, vatRatePercent, outstandingCents) : 0;
  return {
    customerId: customer.id,
    customerName: customer.name,
    totalDueCents: outstanding.reduce((sum, e) => sum + e.outstandingCents, 0),
    withholdingDueCents: outstanding.reduce((sum, e) => sum + withholdingOf(e.sale, e.outstandingCents), 0),
    invoices: outstanding.map(({ sale, outstandingCents }) => ({
      withholdingCents: withholdingOf(sale, outstandingCents),
      id: sale.id,
      invoiceNumber: sale.invoiceNumber as string,
      issuedAt: sale.localCreatedAt.toISOString(),
      dueDate: sale.dueDate,
      grandTotalCents: sale.grandTotalCents,
      amountPaidCents: sale.amountPaidCents,
      outstandingCents,
      paymentStatus: sale.paymentStatus,
      locationId: sale.locationId,
    })),
  };
}

export async function getCustomerDebt(tenantId: string, customerId: string): Promise<MobileCustomerDebt> {
  return withTenantContext(tenantId, (tx) => loadCustomerDebt(tx, tenantId, customerId));
}

export type MobileCollectPaymentResult = {
  /** One entry per invoice this payment was applied to, oldest first. */
  allocations: Array<{ saleId: string; invoiceNumber: string; amountCents: number }>;
  remainingDueCents: number;
};

/**
 * Applies one payment from a customer across their outstanding invoices, oldest first — the
 * mobile counterpart of a cashier walking through DESKTOP's Invoices screen recording a payment on
 * each one in turn. Never more than what's owed. Idempotent on the client-minted `id`: each slice
 * is stored as invoice payment "<id>_<n>", and a retry that finds any of them already on record
 * returns the earlier result instead of charging the customer twice.
 */
/** The slices of a collect made in the last minute with this amount, method and reference (one
 * collect = entries `payment_<key>_<n>` across the customer's invoices), or null. */
function recentCollect(
  invoices: Array<{ id: string; invoiceNumber: string | null; payments: Prisma.JsonValue }>,
  next: { paymentMethodId: string; amountCents: number; reference?: string | null },
): MobileCollectPaymentResult["allocations"] | null {
  type Entry = { id?: string; amountCents: number; paymentMethodId?: string; reference?: string | null; receivedAt?: string };
  const groups = new Map<string, { entries: Entry[]; allocations: MobileCollectPaymentResult["allocations"] }>();
  for (const inv of invoices) {
    for (const entry of Array.isArray(inv.payments) ? (inv.payments as unknown as Entry[]) : []) {
      const key = entry.id?.match(/^(payment_.+)_\d+$/)?.[1];
      if (!key) continue;
      const group = groups.get(key) ?? { entries: [], allocations: [] };
      group.entries.push(entry);
      group.allocations.push({ saleId: inv.id, invoiceNumber: inv.invoiceNumber as string, amountCents: entry.amountCents });
      groups.set(key, group);
    }
  }
  for (const { entries, allocations } of groups.values()) {
    const total = entries.reduce((sum, entry) => sum + entry.amountCents, 0);
    const first = entries[0]!;
    if (total === next.amountCents && isRepeatPayment([{ ...first, amountCents: total }], next)) return allocations;
  }
  return null;
}

export async function collectCustomerPayment(tenantId: string, employeeId: string, customerId: string, input: unknown): Promise<MobileCollectPaymentResult> {
  const parsed = mobileCollectCustomerPaymentSchema.parse(input);
  const paymentKey = parsed.id.startsWith("payment_") ? parsed.id : `payment_${parsed.id}`;

  const notices: InvoicePaymentNotice[] = [];
  const result = await withTenantContext(tenantId, async (tx) => {
    const customer = await tx.customer.findUnique({ where: { id: customerId }, select: { tenantId: true } });
    if (!customer || customer.tenantId !== tenantId) throw new NotFoundError("Customer not found");
    // One collect per customer at a time (four server copies), so the checks below see each other.
    await tx.$executeRaw`SELECT 1 FROM "customers" WHERE "id" = ${customerId} FOR UPDATE`;

    // Retry check: any invoice of this customer already carrying a slice of this payment?
    const invoices = await tx.sale.findMany({ where: { tenantId, customerId, invoiceNumber: { not: null } }, select: { id: true, invoiceNumber: true, payments: true } });
    const earlier: MobileCollectPaymentResult["allocations"] = [];
    for (const inv of invoices) {
      const entries = Array.isArray(inv.payments) ? (inv.payments as Array<{ id?: string; amountCents?: number }>) : [];
      for (const p of entries) {
        if (p.id?.startsWith(`${paymentKey}_`)) earlier.push({ saleId: inv.id, invoiceNumber: inv.invoiceNumber as string, amountCents: p.amountCents ?? 0 });
      }
    }
    if (earlier.length > 0) {
      const debt = await loadCustomerDebt(tx, tenantId, customerId);
      return { allocations: earlier, remainingDueCents: debt.totalDueCents };
    }
    // Double tap with a fresh id: the same amount, method and reference collected from this customer
    // within a minute is that payment again, not new money.
    const repeat = recentCollect(invoices, parsed);
    if (repeat) {
      const debt = await loadCustomerDebt(tx, tenantId, customerId);
      return { allocations: repeat, remainingDueCents: debt.totalDueCents };
    }

    const debt = await loadCustomerDebt(tx, tenantId, customerId);
    if (debt.totalDueCents <= 0) throw new HttpError(400, "This customer doesn't owe anything right now");
    // Branch staff collect only against their own storefront's invoices.
    const scope = await paymentStorefrontScope(tx, employeeId);
    const payable = scope ? debt.invoices.filter((invoice) => invoice.locationId === scope) : debt.invoices;
    // A withholding customer keeps 2% of each invoice not yet withheld: only the rest is cash due.
    const payableCents = payable.reduce((sum, invoice) => sum + invoice.outstandingCents - invoice.withholdingCents, 0);
    if (payableCents <= 0) throw new HttpError(400, "This customer doesn't owe anything at your storefront");
    if (parsed.amountCents > payableCents) {
      throw new HttpError(
        400,
        scope
          ? `That's more than the ${(payableCents / 100).toFixed(2)} this customer owes at your storefront`
          : `That's more than the ${(payableCents / 100).toFixed(2)} this customer owes`,
      );
    }

    let remaining = parsed.amountCents;
    let withheldTotal = 0;
    const allocations: MobileCollectPaymentResult["allocations"] = [];
    for (const invoice of payable) {
      if (remaining <= 0) break;
      const slice = Math.min(remaining, invoice.outstandingCents - invoice.withholdingCents);
      if (slice <= 0) continue;
      await applyPayment(tx, tenantId, employeeId, invoice.id, {
        id: `${paymentKey}_${allocations.length + 1}`,
        paymentMethodId: parsed.paymentMethodId,
        amountCents: slice,
        reference: parsed.reference,
        notes: parsed.notes,
        // Withholding VAT goes with the invoice's first payment (lib/withholding-vat.ts).
        withholding: invoice.withholdingCents > 0 ? { amountCents: invoice.withholdingCents, certificate: null } : undefined,
      }, undefined, notices);
      allocations.push({ saleId: invoice.id, invoiceNumber: invoice.invoiceNumber, amountCents: slice });
      remaining -= slice;
      withheldTotal += invoice.withholdingCents;
    }
    return { allocations, remainingDueCents: debt.totalDueCents - parsed.amountCents - withheldTotal };
  });
  notifyInvoicePayments(tenantId, notices);
  return result;
}

// ---------------------------------------------------------------------------------------------
// Edit — DESKTOP's customer-service.ts updateCustomer (+ setCustomerStatus via `status`).
// ---------------------------------------------------------------------------------------------

export type MobileCustomerDetail = {
  id: string;
  customerCode: string;
  customerType: string;
  name: string;
  phone: string;
  companyName: string | null;
  salesRegion: string | null;
  email: string | null;
  kraPin: string | null;
  physicalAddress: string | null;
  creditLimitCents: number | null;
  paymentTermsDays: number | null;
  /** A withholding VAT agent (lib/withholding-vat.ts). */
  withholdsVat: boolean;
  notes: string | null;
  status: string;
  /** Who handles this customer: whoever created it, then the others (custom profile feature "ownRecordsOnly"). */
  salesPeople: Array<{ id: string; name: string }>;
  /** For someone who may change that list: every active employee to choose from; otherwise null. */
  assignableSalesPeople: Array<{ id: string; name: string }> | null;
};

export async function getCustomerDetail(tenantId: string, customerId: string, mayAssign = false): Promise<MobileCustomerDetail> {
  return withTenantContext(tenantId, async (tx) => {
    const c = await tx.customer.findUnique({ where: { id: customerId } });
    if (!c || c.tenantId !== tenantId) throw new NotFoundError("Customer not found");
    const employees = await tx.employee.findMany({ where: { tenantId, status: "active" }, select: { id: true, firstName: true, lastName: true }, orderBy: { firstName: "asc" } });
    const person = (id: string) => {
      const e = employees.find((row) => row.id === id);
      return e ? { id, name: `${e.firstName} ${e.lastName}`.trim() } : null;
    };
    const salesPeople = [...new Set([c.createdBy, ...c.handlerIds].filter((id): id is string => Boolean(id)))]
      .map(person)
      .filter((p): p is { id: string; name: string } => p !== null);
    return {
      salesPeople,
      assignableSalesPeople: mayAssign ? employees.map((e) => ({ id: e.id, name: `${e.firstName} ${e.lastName}`.trim() })) : null,
      id: c.id,
      customerCode: c.customerCode,
      customerType: c.customerType,
      name: c.name,
      phone: c.phone,
      companyName: c.companyName,
      salesRegion: c.salesRegion,
      email: c.email,
      kraPin: c.kraPin,
      physicalAddress: c.physicalAddress,
      creditLimitCents: c.creditLimitCents,
      paymentTermsDays: c.paymentTermsDays,
      withholdsVat: c.withholdsVat,
      notes: c.notes,
      status: c.status,
    };
  });
}

/** Same phone-uniqueness rule DESKTOP's updateCustomer applies (assertUniquePhone, excluding itself). */
/** `mayAssign`: whether this person may change who handles the customer (salesPersonIds). */
export async function updateCustomer(tenantId: string, customerId: string, input: unknown, mayAssign = false): Promise<{ id: string }> {
  const { salesPersonIds, paymentTermsDays, ...parsed } = mobileUpdateCustomerSchema.parse(input);
  const now = new Date();
  return withTenantContext(tenantId, async (tx) => {
    const existing = await tx.customer.findUnique({ where: { id: customerId }, select: { tenantId: true, createdBy: true } });
    if (!existing || existing.tenantId !== tenantId) throw new NotFoundError("Customer not found");
    // Who handles it: the first one owns it (createdBy when it has none), the rest share it.
    let handlers: { createdBy?: string; handlerIds: string[] } | null = null;
    if (mayAssign && salesPersonIds) {
      const ids = [...new Set(salesPersonIds)];
      const found = await tx.employee.count({ where: { tenantId, id: { in: ids } } });
      if (found !== ids.length) throw new NotFoundError("A chosen salesperson was not found");
      const owner = existing.createdBy ?? ids[0];
      handlers = { ...(existing.createdBy ? {} : owner ? { createdBy: owner } : {}), handlerIds: ids.filter((id) => id !== owner) };
    }
    const duplicate = await tx.customer.findFirst({ where: { tenantId, phone: parsed.phone, id: { not: customerId } }, select: { name: true } });
    if (duplicate) throw new ConflictError(`Phone ${parsed.phone} is already used by ${duplicate.name}`);
    await tx.customer.update({
      where: { id: customerId },
      data: {
        ...parsed,
        ...(handlers ?? {}),
        // Default payment terms are the boss's call (same people who assign salespeople), never a salesperson's.
        ...(mayAssign && paymentTermsDays !== undefined ? { paymentTermsDays } : {}),
        deviceId: OWNER_APP_DEVICE_ID,
        localUpdatedAt: now,
        syncedAt: now,
      },
    });
    return { id: customerId };
  });
}
