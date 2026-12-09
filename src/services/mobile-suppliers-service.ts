import { supplierBalances, supplierUsdBalances } from "../lib/supplier-balances.js";
import { rateForSupplier } from "../lib/exchange-rates.js";
import { randomUUID } from "node:crypto";
import { ConflictError, NotFoundError } from "../lib/http-error.js";
import { ensureEmployeeMobileSequence, mintMobileDocumentNumber } from "../lib/mobile-numbering.js";
import { withTenantContext } from "../lib/tenant-context.js";
import type { MobileSession } from "../middleware/mobile-auth.js";
import { type MobileCreateSupplierInput, mobileCreateSupplierSchema, mobileSupplierBalanceAdjustSchema, mobileUpdateSupplierSchema } from "../schemas/mobile.js";

/** Same synthetic deviceId used by every other Owner-App-originated write — see
 * mobile-checkout-service.ts's own doc comment for why. */
const OWNER_APP_DEVICE_ID = "owner-app";

/** Matches DESKTOP's own supplier-service.ts prefix exactly ("SUP", 6 digits). */
const SUPPLIER_CODE_PREFIX = "SUP";
const SUPPLIER_CODE_DIGITS = 6;

/** currency: "USD" = shown with dollars next to shillings on everything purchases. */
export type MobileSupplier = { id: string; businessName: string; phone1: string; supplierType: string; currency: string };

const SUPPLIER_SELECT = { id: true, businessName: true, phone1: true, supplierType: true, currency: true } as const;

/** Without this a role only ever sees local suppliers and their purchases, whatever else it's ticked for. */
export function seesInternationalSuppliers(session: MobileSession): boolean {
  return Boolean(session.isSuperAdmin || session.permissions?.international_suppliers?.includes("view"));
}

/** A hidden supplier reads as not existing, rather than announcing itself. */
export async function assertSupplierVisible(session: MobileSession, supplierId: string): Promise<void> {
  if (seesInternationalSuppliers(session)) return;
  const supplier = await withTenantContext(session.tenantId, (tx) => tx.supplier.findUnique({ where: { id: supplierId }, select: { supplierType: true } }));
  if (supplier?.supplierType !== "local") throw new NotFoundError("Supplier not found");
}

/** Backs Checkout's "Sourced from another shop" supplier picker and every other supplier picker
 * (New Purchase) — the Suppliers tab itself uses listSuppliersWithBalances below. `localOnly` is for a
 * role with no supplier or purchase access of its own (e.g. a Cashier): international suppliers stay hidden. */
export async function listSuppliers(tenantId: string, localOnly = false): Promise<MobileSupplier[]> {
  return withTenantContext(tenantId, async (tx) =>
    tx.supplier.findMany({
      where: { tenantId, status: "active", ...(localOnly ? { supplierType: "local" } : {}) },
      select: SUPPLIER_SELECT,
      orderBy: { businessName: "asc" },
    }),
  );
}

/** The fast path for adding a supplier mid-checkout — mirrors DESKTOP's own QuickCreateSupplierModal:
 * businessName + phone1 required, contactPerson optional, paymentOption hardcoded to "cash". */
export async function createSupplier(tenantId: string, employeeId: string, input: unknown, options: { forceLocal: boolean }): Promise<MobileSupplier> {
  const parsed: MobileCreateSupplierInput = mobileCreateSupplierSchema.parse(input);
  const now = new Date();

  return withTenantContext(tenantId, async (tx) => {
    const employee = await tx.employee.findUniqueOrThrow({ where: { id: employeeId } });
    const mobileDeviceSequence = await ensureEmployeeMobileSequence(tx, tenantId, employeeId, employee.mobileDeviceSequence);
    const supplierCode = await mintMobileDocumentNumber(tx, tenantId, mobileDeviceSequence, SUPPLIER_CODE_PREFIX, SUPPLIER_CODE_DIGITS);

    return tx.supplier.create({
      data: {
        id: `supplier_${randomUUID()}`,
        tenantId,
        deviceId: OWNER_APP_DEVICE_ID,
        supplierCode,
        businessName: parsed.businessName,
        contactPerson: parsed.contactPerson ?? null,
        phone1: parsed.phone1,
        supplierType: options.forceLocal ? "local" : (parsed.supplierType ?? "local"),
        // International suppliers trade in dollars unless told otherwise.
        currency: options.forceLocal ? "KES" : (parsed.currency ?? (parsed.supplierType === "international" ? "USD" : "KES")),
        paymentOption: "cash",
        status: "active",
        localCreatedAt: now,
        localUpdatedAt: now,
      },
      select: SUPPLIER_SELECT,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Supplier balances match desktop: received goods + supplier shipping fee - payments,
// plus standalone adjustments. Purchase-linked ledger entries remain available as audit history.
// Positive = owed to the supplier; negative = supplier credit.
// ---------------------------------------------------------------------------------------------

/** balanceUsd: a USD supplier's balance in dollars, each purchase and payment at its own rate. */
export type MobileSupplierWithBalance = MobileSupplier & { supplierCode: string; balanceCents: number; balanceUsd: number | null };

export type MobileSupplierBalanceEntry = {
  id: string;
  entryType: string;
  amountCents: number;
  notes: string | null;
  /** The purchase number when the entry came from a purchase. */
  reference: string | null;
  performedByName: string | null;
  createdAt: string;
  /** Shillings per 1 USD (USD suppliers). */
  exchangeRate: number | null;
};

/** Suppliers tab list — biggest balance owed first. */
export async function listSuppliersWithBalances(tenantId: string, localOnly = false): Promise<MobileSupplierWithBalance[]> {
  return withTenantContext(tenantId, async (tx) => {
    const [suppliers, balanceBySupplier, usdBySupplier] = await Promise.all([
      tx.supplier.findMany({ where: { tenantId, ...(localOnly ? { supplierType: "local" } : {}) }, select: { ...SUPPLIER_SELECT, supplierCode: true } }),
      supplierBalances(tx, tenantId),
      supplierUsdBalances(tx, tenantId),
    ]);
    return suppliers
      .map((sup) => ({ ...sup, balanceCents: balanceBySupplier.get(sup.id) ?? 0, balanceUsd: sup.currency === "USD" ? (usdBySupplier.get(sup.id) ?? 0) : null }))
      .sort((a, b) => b.balanceCents - a.balanceCents || a.businessName.localeCompare(b.businessName));
  });
}

/** DESKTOP's listSupplierBalanceEntries — most recent first. */
export async function listSupplierBalanceEntries(tenantId: string, supplierId: string): Promise<MobileSupplierBalanceEntry[]> {
  return withTenantContext(tenantId, async (tx) => {
    const supplier = await tx.supplier.findUnique({ where: { id: supplierId }, select: { tenantId: true } });
    if (!supplier || supplier.tenantId !== tenantId) throw new NotFoundError("Supplier not found");

    const entries = await tx.supplierBalanceEntry.findMany({ where: { tenantId, supplierId }, orderBy: { localCreatedAt: "desc" }, take: 200 });
    const purchaseIds = [...new Set(entries.filter((e) => e.referenceType === "purchase" && e.referenceId).map((e) => e.referenceId as string))];
    const employeeIds = [...new Set(entries.map((e) => e.performedBy).filter((id): id is string => Boolean(id)))];
    const [purchases, employees] = await Promise.all([
      tx.purchase.findMany({ where: { id: { in: purchaseIds } }, select: { id: true, purchaseNumber: true } }),
      tx.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, firstName: true, lastName: true } }),
    ]);
    const purchaseNumberById = new Map(purchases.map((p) => [p.id, p.purchaseNumber]));
    const employeeNameById = new Map(employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]));

    return entries.map((e) => ({
      id: e.id,
      entryType: e.entryType,
      amountCents: e.amountCents,
      notes: e.notes,
      reference: e.referenceId ? (purchaseNumberById.get(e.referenceId) ?? null) : null,
      performedByName: e.performedBy ? (employeeNameById.get(e.performedBy) ?? null) : null,
      createdAt: e.localCreatedAt.toISOString(),
      exchangeRate: e.exchangeRate,
    }));
  });
}

/** DESKTOP's adjustSupplierBalance. Idempotent on the client-minted `id` (the entry's own id). */
export async function adjustSupplierBalance(tenantId: string, employeeId: string, supplierId: string, input: unknown): Promise<{ id: string; balanceCents: number }> {
  const parsed = mobileSupplierBalanceAdjustSchema.parse(input);
  const entryId = parsed.id.startsWith("supplier_balance_") ? parsed.id : `supplier_balance_${parsed.id}`;
  const now = new Date();

  return withTenantContext(tenantId, async (tx) => {
    const supplier = await tx.supplier.findUnique({ where: { id: supplierId }, select: { tenantId: true, currency: true } });
    if (!supplier || supplier.tenantId !== tenantId) throw new NotFoundError("Supplier not found");
    const exchangeRate = await rateForSupplier(supplier.currency, parsed.exchangeRate);

    const existing = await tx.supplierBalanceEntry.findUnique({ where: { id: entryId }, select: { id: true } });
    if (!existing) {
      await tx.supplierBalanceEntry.create({
        data: {
          id: entryId,
          tenantId,
          deviceId: OWNER_APP_DEVICE_ID,
          supplierId,
          entryType: "manual_adjustment",
          amountCents: parsed.amountCents,
          referenceType: null,
          referenceId: null,
          notes: parsed.notes,
          performedBy: employeeId,
          exchangeRate,
          // Immutable row — same localCreatedAt-for-both convention as StockMovement.
          localCreatedAt: now,
          localUpdatedAt: now,
        },
      });
    }
    const balances = await supplierBalances(tx, tenantId, supplierId);
    return { id: entryId, balanceCents: balances.get(supplierId) ?? 0 };
  });
}

// ---------------------------------------------------------------------------------------------
// Edit — DESKTOP's supplier-service.ts updateSupplier (+ setSupplierStatus via `status`).
// ---------------------------------------------------------------------------------------------

export type MobileSupplierDetail = {
  supplierType: string;
  currency: string;
  id: string;
  supplierCode: string;
  businessName: string;
  contactPerson: string | null;
  phone1: string;
  phone2: string | null;
  email: string | null;
  kraPin: string | null;
  town: string | null;
  physicalAddress: string | null;
  paymentOption: string;
  mpesaName: string | null;
  mpesaNumber: string | null;
  bankName: string | null;
  bankAccountName: string | null;
  bankAccountNumber: string | null;
  creditLimitCents: number | null;
  notes: string | null;
  status: string;
};

export async function getSupplierDetail(tenantId: string, supplierId: string): Promise<MobileSupplierDetail> {
  return withTenantContext(tenantId, async (tx) => {
    const s = await tx.supplier.findUnique({ where: { id: supplierId } });
    if (!s || s.tenantId !== tenantId) throw new NotFoundError("Supplier not found");
    return {
      id: s.id,
      supplierType: s.supplierType,
      currency: s.currency,
      supplierCode: s.supplierCode,
      businessName: s.businessName,
      contactPerson: s.contactPerson,
      phone1: s.phone1,
      phone2: s.phone2,
      email: s.email,
      kraPin: s.kraPin,
      town: s.town,
      physicalAddress: s.physicalAddress,
      paymentOption: s.paymentOption,
      mpesaName: s.mpesaName,
      mpesaNumber: s.mpesaNumber,
      bankName: s.bankName,
      bankAccountName: s.bankAccountName,
      bankAccountNumber: s.bankAccountNumber,
      creditLimitCents: s.creditLimitCents,
      notes: s.notes,
      status: s.status,
    };
  });
}

/** DESKTOP's assertUniqueBusinessName rule (case-insensitive here), excluding itself. */
export async function updateSupplier(tenantId: string, supplierId: string, input: unknown): Promise<{ id: string }> {
  const parsed = mobileUpdateSupplierSchema.parse(input);
  const now = new Date();
  return withTenantContext(tenantId, async (tx) => {
    const existing = await tx.supplier.findUnique({ where: { id: supplierId }, select: { tenantId: true } });
    if (!existing || existing.tenantId !== tenantId) throw new NotFoundError("Supplier not found");
    const duplicate = await tx.supplier.findFirst({
      where: { tenantId, businessName: { equals: parsed.businessName, mode: "insensitive" }, id: { not: supplierId } },
      select: { id: true },
    });
    if (duplicate) throw new ConflictError(`A supplier named "${parsed.businessName}" already exists`);
    await tx.supplier.update({
      where: { id: supplierId },
      data: { ...parsed, deviceId: OWNER_APP_DEVICE_ID, localUpdatedAt: now, syncedAt: now },
    });
    return { id: supplierId };
  });
}
