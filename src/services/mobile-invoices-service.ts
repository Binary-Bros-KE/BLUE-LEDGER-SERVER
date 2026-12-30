import { assertWithinCreditLimit } from "../lib/credit-limit.js";
import type { InvoicePaymentNotice } from "../lib/invoice-payment-notices.js";
import { notifyInvoicePayments } from "./invoice-payment-notification-service.js";
import { invoiceBalanceCents } from "../lib/credit-note.js";
import { hasWithholding, isWithholdingPayment, WITHHOLDING_VAT_METHOD_ID, WITHHOLDING_VAT_METHOD_NAME } from "../lib/withholding-vat.js";
import { assertNoCreditNotes, creditedValueForSale } from "../lib/invoice-credit.js";
import { buildSaleVerifications } from "./mpesa-verification-service.js";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { HttpError, NotFoundError } from "../lib/http-error.js";
import { buildServiceCharges, type MobileServiceChargeInput, prepareMobileCart, sumServiceChargeFees } from "../lib/mobile-cart.js";
import {
  deductInvoiceStock,
  type InvoiceStockSource,
  lineStockLocationId,
  resolveLineStockLocationIds,
  restockInvoiceStock,
  stockSourceOfLocation,
} from "../lib/invoice-stock.js";
import { buildDeliveryJson, createDeliveryCostExpenseIfNeeded } from "../lib/mobile-delivery.js";
import { ensureEmployeeMobileSequence, mintMobileDocumentNumber } from "../lib/mobile-numbering.js";
import type { TenantTaxConfig } from "../lib/tax-breakdown.js";
import { withTenantContext } from "../lib/tenant-context.js";
import {
  type MobileInvoiceInput,
  mobileInvoiceSchema,
  type MobileMarkPaidInput,
  mobileMarkPaidSchema,
  type MobileRecordPaymentInput,
  mobileRecordPaymentSchema,
} from "../schemas/mobile.js";
import { computePaymentStatus } from "./share-service.js";
import { OWNER_APP_DEVICE_ID, resolveMobileLocation } from "./mobile-checkout-service.js";
import { notifyNewSales } from "./sale-notification-service.js";
import { isRepeatPayment } from "../lib/repeat-payment.js";
import { hasProfileFeature } from "../lib/custom-profiles.js";

/** Matches DESKTOP's own invoice-service.ts prefix exactly ("INV", 6 digits). */
const INVOICE_PREFIX = "INV";
const INVOICE_DIGITS = 6;

export type MobileInvoiceResult = { id: string };

/** A line as stored in Sale.items — only the fields the stock-source logic reads. */
type StoredStockLine = {
  productId: string;
  variantKey?: string | null;
  quantity: number;
  isLocallySourced: boolean;
  stockLocationId?: string | null;
};

const lineKey = (line: { productId: string; variantKey?: string | null | undefined }): string => `${line.productId}:${line.variantKey ?? ""}`;

/** Each submitted line's stock source: its own stockSource, else the matching existing line's source
 * (edit — same product+variant keeps where it came from), else the legacy invoice-level stockSource,
 * else "storefront". */
function submittedLineSources(
  items: Array<{ productId: string; variantKey?: string | null | undefined; stockSource?: InvoiceStockSource | undefined }>,
  invoiceLevel: InvoiceStockSource | undefined,
  existing?: { items: StoredStockLine[]; sale: { stockLocationId: string | null } },
): InvoiceStockSource[] {
  const existingByKey = new Map(
    (existing?.items ?? []).map((line) => [lineKey(line), stockSourceOfLocation(lineStockLocationId(line, existing!.sale))]),
  );
  return items.map((item) => item.stockSource ?? existingByKey.get(lineKey(item)) ?? invoiceLevel ?? "storefront");
}

type SalePayment = {
  id: string;
  paymentMethodId: string;
  paymentMethodName: string;
  amountCents: number;
  reference: string | null;
  receivedBy: string;
  receivedByName: string;
  receivedAt: string;
  notes: string | null;
};

async function requireActivePaymentMethod(
  tx: Prisma.TransactionClient,
  tenantId: string,
  paymentMethodId: string,
): Promise<{ id: string; name: string; requiresReference: boolean }> {
  const method = await tx.paymentMethod.findUnique({ where: { id: paymentMethodId } });
  if (!method || method.tenantId !== tenantId) throw new NotFoundError("Payment method not found");
  if (!method.isActive) throw new HttpError(400, `"${method.name}" is not active`);
  return { id: method.id, name: method.name, requiresReference: method.requiresReference };
}

async function requireInvoiceRow(tx: Prisma.TransactionClient, tenantId: string, id: string) {
  const row = await tx.sale.findUnique({ where: { id } });
  if (!row || row.tenantId !== tenantId) throw new NotFoundError("Invoice not found");
  if (!row.invoiceNumber) throw new HttpError(400, "This sale is not an invoice");
  return row;
}

/** Creates a new invoice — goods/services are considered delivered now, payment can follow over
 * time. Mirrors DESKTOP's own invoice-service.ts createInvoice/insertInvoiceFromCart: real
 * server-side cart preparation (prepareMobileCart), immediate stock deduction (same
 * trackStock && !isLocallySourced condition as checkout), an optional initial payment, and the same
 * delivery-cost-expense side effect checkout has. */
export async function createInvoice(tenantId: string, employeeId: string, input: unknown): Promise<MobileInvoiceResult> {
  const parsed: MobileInvoiceInput = mobileInvoiceSchema.parse(input);
  const result = await withTenantContext(tenantId, (tx) => createInvoiceInTx(tx, tenantId, employeeId, parsed), { timeoutMs: 15_000 });
  if (result.created) notifyNewSales(tenantId, [result.id]);
  return { id: result.id };
}

/** createInvoice's own work inside a caller's transaction — also how approving a Customer Order
 * Request (order-request-service.ts) creates its invoice, in the same transaction as the approval.
 * `created` is false when `parsed.id` already exists (a retry): nothing is written again. The caller
 * sends the new-sale notification once its transaction has committed. */
export async function createInvoiceInTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  employeeId: string,
  parsed: MobileInvoiceInput,
  /** M-Pesa verification already done (a Customer Order Request paid before delivery locked its code
   * to this sale id when it was placed) — used as is instead of verifying again. */
  options: {
    mpesaVerifications?: Record<string, unknown> | null;
    /** A Customer Order Request's invoice: stock is taken at dispatch (deductSaleStock), not now. */
    deferStock?: boolean;
  } = {},
): Promise<{ id: string; created: boolean }> {
      const saleId = parsed.id ? (parsed.id.startsWith("sale_") ? parsed.id : `sale_${parsed.id}`) : `sale_${randomUUID()}`;
      if (parsed.id) {
        const existing = await tx.sale.findUnique({ where: { id: saleId }, select: { id: true } });
        if (existing) return { id: existing.id, created: false };
      }

      const [tenant, employee, customer] = await Promise.all([
        tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { vatRatePercent: true, pricesTaxInclusive: true } }),
        tx.employee.findUniqueOrThrow({ where: { id: employeeId } }),
        tx.customer.findUnique({ where: { id: parsed.customerId } }),
      ]);
      if (!customer || customer.tenantId !== tenantId) throw new NotFoundError("Customer not found");

      const locationId = await resolveMobileLocation(tx, tenantId, employee.branchId, parsed.locationId);
      const tenantTaxConfig: TenantTaxConfig = { vatRatePercent: tenant.vatRatePercent, pricesTaxInclusive: tenant.pricesTaxInclusive };
      // Per line: null = the storefront itself, otherwise the Main Store (admin toggle — see
      // invoice-stock.ts). prepareMobileCart checks each line at its own location and stamps it on the
      // stored line; deductInvoiceStock below applies the Main Store earmark rule.
      const lineStockLocationIds = await resolveLineStockLocationIds(tx, tenantId, submittedLineSources(parsed.items, parsed.stockSource));
      const cart = await prepareMobileCart(tx, tenantId, locationId, parsed.items, tenantTaxConfig, { checkStock: true, lineStockLocationIds });

      const deliveryFeeCents = parsed.delivery?.feeCents ?? 0;
      const serviceChargeFeeCents = sumServiceChargeFees(parsed.serviceCharges);
      const grandTotalCents = cart.grandTotalCents + deliveryFeeCents + serviceChargeFeeCents;

      let payments: SalePayment[] = [];
      let amountPaidCents = 0;
      const now = new Date();

      if (parsed.initialPayment) {
        const method = await requireActivePaymentMethod(tx, tenantId, parsed.initialPayment.paymentMethodId);
        if (method.requiresReference && !parsed.initialPayment.reference?.trim()) {
          throw new HttpError(400, `${method.name} requires a reference number`);
        }
        if (parsed.initialPayment.amountCents > grandTotalCents) {
          throw new HttpError(400, "The initial payment can't exceed the invoice total");
        }
        amountPaidCents = parsed.initialPayment.amountCents;
        payments = [
          {
            id: `payment_${randomUUID()}`,
            paymentMethodId: method.id,
            paymentMethodName: method.name,
            amountCents: amountPaidCents,
            reference: parsed.initialPayment.reference?.trim() || null,
            receivedBy: employeeId,
            receivedByName: `${employee.firstName} ${employee.lastName}`.trim(),
            receivedAt: now.toISOString(),
            notes: null,
          },
        ];
      }

      const balanceDueCents = grandTotalCents - amountPaidCents;
      // Credit limit: a record-keeping field only, except with custom profile "creditLimitEnforced"
      // (the apps pre-check it, so a refused form keeps its contents). Covers order approval too.
      await assertWithinCreditLimit(tx, tenantId, parsed.customerId, balanceDueCents, { exceptSaleId: saleId });
      const paymentStatus = computePaymentStatus({ balanceDueCents, amountPaidCents, dueDate: parsed.dueDate, cancelled: false });

      const mobileDeviceSequence = await ensureEmployeeMobileSequence(tx, tenantId, employeeId, employee.mobileDeviceSequence);
      const invoiceNumber = await mintMobileDocumentNumber(tx, tenantId, mobileDeviceSequence, INVOICE_PREFIX, INVOICE_DIGITS);
      const { json: deliveryJson, riderName } = await buildDeliveryJson(tx, tenantId, mobileDeviceSequence, parsed.delivery, now);
      const preparedServiceCharges = buildServiceCharges(parsed.serviceCharges, now);
      const mpesaVerifications = !parsed.initialPayment
        ? null
        : options.mpesaVerifications !== undefined
          ? (options.mpesaVerifications as Awaited<ReturnType<typeof buildSaleVerifications>>)
          : await buildSaleVerifications(tx, {
              tenantId,
              locationId,
              saleId,
              claimKey: parsed.mpesaClaimKey,
              entries: [{ paymentMethodId: parsed.initialPayment.paymentMethodId, reference: parsed.initialPayment.reference?.trim() || null }],
              existing: null,
              enforce: true,
            });

      await tx.sale.create({
        data: {
          id: saleId,
          tenantId,
          deviceId: OWNER_APP_DEVICE_ID,
          ...(mpesaVerifications ? { mpesaVerifications: mpesaVerifications as unknown as Prisma.InputJsonValue } : {}),
          receiptNumber: null,
          locationId,
          employeeId,
          customerId: parsed.customerId,
          saleStatus: "completed",
          subtotalCents: cart.subtotalCents,
          discountAmountCents: cart.discountAmountCents,
          taxAmountCents: cart.taxAmountCents,
          grandTotalCents,
          paymentMethodId: null,
          paymentReference: null,
          amountReceivedCents: null,
          changeGivenCents: null,
          notes: null,
          // DESKTOP stamps an invoice's completed_at with its creation time — every report finds
          // invoices (and payments later received on them) by it. See the
          // 20261028120000_backfill_mobile_invoice_completed_at migration.
          completedAt: now,
          transactionType: parsed.transactionType,
          paymentStatus,
          invoiceNumber,
          invoiceDate: now.toISOString(),
          dueDate: parsed.dueDate,
          amountPaidCents,
          balanceDueCents,
          invoiceNotes: parsed.invoiceNotes?.trim() || null,
          includeTaxBreakdown: parsed.includeTaxBreakdown,
          includeBusinessInfo: parsed.includeBusinessInfo,
          payments,
          items: cart.items,
          serviceCharges: preparedServiceCharges,
          delivery: deliveryJson ?? Prisma.JsonNull,
          localCreatedAt: now,
          localUpdatedAt: now,
        },
      });

      if (!options.deferStock) await deductInvoiceStock(tx, {
        tenantId,
        employeeId,
        storefrontId: locationId,
        lines: cart.stockMovementRows.map((movement) => ({
          productId: movement.productId,
          quantity: -movement.quantityChange,
          stockLocationId: movement.stockLocationId,
        })),
        referenceId: saleId,
        now,
      });

      if (parsed.delivery) {
        await createDeliveryCostExpenseIfNeeded(tx, tenantId, OWNER_APP_DEVICE_ID, mobileDeviceSequence, {
          documentNumber: invoiceNumber,
          customerName: customer.name,
          delivery: parsed.delivery,
          riderName,
          locationId,
          paymentMethodId: parsed.initialPayment?.paymentMethodId ?? null,
          now,
        });
      }

      return { id: saleId, created: true };
}

export type MobileEditableItem = {
  productId: string;
  /** shared-stock variant + its name (lib/variants.ts) — kept when the document is edited */
  variantKey?: string | null;
  variantLabel?: string | null;
  /** DESKTOP section, carried through */
  sectionLabel?: string | null;
  quantity: number;
  unitPriceCents: number;
  unitCode?: string | null;
  discountAmountCents: number;
  isLocallySourced: boolean;
  localCostCents: number | null;
  localSupplierId: string | null;
  /** Invoices only: where this line's stock comes from — the edit form pre-selects it per line. */
  stockSource?: InvoiceStockSource;
};

export type MobileEditableDelivery = {
  riderId: string | null;
  recipientName: string;
  country: string;
  town: string;
  physicalAddress: string;
  notes: string;
  feeCents: number;
  costCents: number;
};

export type MobileInvoiceEditData = {
  customerId: string;
  transactionType: string;
  dueDate: string;
  invoiceNotes: string | null;
  includeTaxBreakdown: boolean;
  includeBusinessInfo: boolean;
  /** Legacy whole-invoice value for an already-deployed APP: "main_store" only when every
   * stock-tracked line is. Current clients read each item's own stockSource instead. */
  stockSource: InvoiceStockSource;
  items: MobileEditableItem[];
  delivery: MobileEditableDelivery | null;
  serviceCharges: MobileServiceChargeInput[];
};

/** Raw, re-editable form of an invoice — deliberately NOT the same view-model SharedDocument/
 * buildSharedDocument produces (that's a DISPLAY shape: no productId, no taxType, no
 * isLocallySourced/localSupplierId — everything a re-edit needs to rebuild items[] for
 * updateInvoice's own mobileInvoiceSchema). Only returned for an invoice that's actually still
 * editable (matches updateInvoice's own requireEditableUnpaidInvoice check) — APP hides its Edit
 * button in this same case, so reaching here with an ineligible invoice would mean the UI and the
 * server disagree about state, not a normal path. */
export async function getInvoiceEditData(tenantId: string, id: string): Promise<MobileInvoiceEditData> {
  return withTenantContext(tenantId, async (tx) => {
    const row = await requireInvoiceRow(tx, tenantId, id);
    if (row.paymentStatus === "cancelled") throw new HttpError(400, "This invoice has been cancelled");
    if (row.amountPaidCents > 0) throw new HttpError(400, "This invoice has payments recorded against it and can no longer be edited");
    if (!row.customerId) throw new HttpError(400, "This invoice has no customer on record");

    const items = row.items as unknown as MobileEditableItem[];
    const delivery = row.delivery as unknown as (MobileEditableDelivery & { [key: string]: unknown }) | null;
    const serviceCharges = row.serviceCharges as unknown as Array<MobileServiceChargeInput & { id: string; createdAt: string }>;

    return {
      customerId: row.customerId,
      transactionType: row.transactionType,
      dueDate: row.dueDate ?? "",
      invoiceNotes: row.invoiceNotes,
      includeTaxBreakdown: row.includeTaxBreakdown,
      includeBusinessInfo: row.includeBusinessInfo,
      stockSource:
        items.length > 0 && items.every((item) => lineStockLocationId(item as StoredStockLine, row)) ? "main_store" : "storefront",
      serviceCharges: serviceCharges.map((charge) => ({ name: charge.name, feeCents: charge.feeCents, costCents: charge.costCents })),
      items: items.map((item) => ({
        productId: item.productId,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        unitCode: item.unitCode ?? null,
        discountAmountCents: item.discountAmountCents,
        isLocallySourced: item.isLocallySourced,
        localCostCents: item.localCostCents,
        localSupplierId: item.localSupplierId,
        variantKey: item.variantKey ?? null,
        variantLabel: item.variantLabel ?? null,
        sectionLabel: item.sectionLabel ?? null,
        stockSource: stockSourceOfLocation(lineStockLocationId(item as StoredStockLine, row)),
      })),
      delivery: delivery
        ? {
            riderId: delivery.riderId,
            recipientName: delivery.recipientName,
            country: delivery.country,
            town: delivery.town,
            physicalAddress: delivery.physicalAddress,
            notes: delivery.notes,
            feeCents: delivery.feeCents,
            costCents: delivery.costCents,
          }
        : null,
    };
  });
}

/** A fully unpaid invoice can be freely re-priced/re-itemized from live product data — same
 * "nothing committed yet" reasoning as a draft quotation, except an invoice's own commitment line is
 * "has any payment been recorded" rather than a status field. Restocks every existing line first,
 * then re-deducts the new cart — same net effect as diffing old vs new quantities, matching
 * DESKTOP's own updateInvoice exactly. The invoice's own storefront is fixed at creation; each line's
 * stock source CAN change on edit (old lines restock to where they came from, new lines deduct from
 * their own source). A line with no stockSource keeps its matching existing line's source. */
export async function updateInvoice(tenantId: string, employeeId: string, id: string, input: unknown): Promise<MobileInvoiceResult> {
  const parsed: MobileInvoiceInput = mobileInvoiceSchema.parse(input);

  return withTenantContext(
    tenantId,
    async (tx) => {
      const row = await requireInvoiceRow(tx, tenantId, id);
      if (row.paymentStatus === "cancelled") throw new HttpError(400, "This invoice has been cancelled");
      if (row.amountPaidCents > 0) throw new HttpError(400, "This invoice has payments recorded against it and can no longer be edited");
      await assertNoCreditNotes(tx, tenantId, id, "edited");

      const [tenant, customer] = await Promise.all([
        tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { vatRatePercent: true, pricesTaxInclusive: true, invoiceEditsDisabled: true } }),
        tx.customer.findUnique({ where: { id: parsed.customerId } }),
      ]);
      if (tenant.invoiceEditsDisabled) throw new HttpError(403, "Invoice editing is disabled for this business");
      if (!customer || customer.tenantId !== tenantId) throw new NotFoundError("Customer not found");

      const tenantTaxConfig: TenantTaxConfig = { vatRatePercent: tenant.vatRatePercent, pricesTaxInclusive: tenant.pricesTaxInclusive };
      const existingItems = row.items as unknown as StoredStockLine[];
      const lineStockLocationIds = await resolveLineStockLocationIds(
        tx,
        tenantId,
        submittedLineSources(parsed.items, parsed.stockSource, { items: existingItems, sale: row }),
      );
      const cart = await prepareMobileCart(tx, tenantId, row.locationId, parsed.items, tenantTaxConfig, { checkStock: false, lineStockLocationIds });
      const deliveryFeeCents = parsed.delivery?.feeCents ?? 0;
      const serviceChargeFeeCents = sumServiceChargeFees(parsed.serviceCharges);
      const grandTotalCents = cart.grandTotalCents + deliveryFeeCents + serviceChargeFeeCents;
      const paymentStatus = computePaymentStatus({ balanceDueCents: grandTotalCents, amountPaidCents: 0, dueDate: parsed.dueDate, cancelled: false });
      await assertWithinCreditLimit(tx, tenantId, parsed.customerId, grandTotalCents, {
        exceptSaleId: id,
        previousCents: row.customerId === parsed.customerId ? row.balanceDueCents : 0,
      });
      const now = new Date();

      // Restock every existing (stock-tracked, non-locally-sourced) line first — same restock
      // condition insertInvoiceFromCart's own deduction uses — then re-deduct the NEW cart. Both
      // happen in the SAME transaction, so a new cart that needs more stock than's available throws
      // and the whole edit rolls back with nothing left half-adjusted, matching DESKTOP exactly.
      await restockInvoiceStock(tx, {
        tenantId,
        employeeId,
        sale: row,
        items: existingItems,
        referenceType: "invoice_edit",
        referenceId: id,
        now,
      });

      const mobileDeviceSequence = await ensureEmployeeMobileSequence(tx, tenantId, employeeId, (await tx.employee.findUniqueOrThrow({ where: { id: employeeId } })).mobileDeviceSequence);
      const { json: deliveryJson } = await buildDeliveryJson(tx, tenantId, mobileDeviceSequence, parsed.delivery, now);
      const preparedServiceCharges = buildServiceCharges(parsed.serviceCharges, now);

      await tx.sale.update({
        where: { id },
        data: {
          customerId: parsed.customerId,
          transactionType: parsed.transactionType,
          dueDate: parsed.dueDate,
          subtotalCents: cart.subtotalCents,
          discountAmountCents: cart.discountAmountCents,
          taxAmountCents: cart.taxAmountCents,
          grandTotalCents,
          balanceDueCents: grandTotalCents,
          paymentStatus,
          invoiceNotes: parsed.invoiceNotes?.trim() || null,
          includeTaxBreakdown: parsed.includeTaxBreakdown,
          includeBusinessInfo: parsed.includeBusinessInfo,
          // Per-line now (items[].stockLocationId) — clear the legacy whole-invoice value so it can
          // never be mistaken for these lines' fallback.
          stockLocationId: null,
          items: cart.items,
          serviceCharges: preparedServiceCharges,
          delivery: deliveryJson ?? Prisma.JsonNull,
          deviceId: OWNER_APP_DEVICE_ID,
          localUpdatedAt: now,
          // syncedAt is @default(now()) — Prisma only applies that on CREATE, never on a later
          // UPDATE. DESKTOP's pull is a delta query (syncedAt: { gt: since }), so leaving this out
          // means the edit stays permanently invisible to every other device — the exact bug already
          // found and fixed once in mobile-working-hours-service.ts. Must be set explicitly on every
          // mobile-originated Sale/Quotation update, not just create.
          syncedAt: now,
        },
      });

      // Re-check stock for the NEW cart now that old items are restocked (checkStock:false above was
      // deliberate — the restock above must land first so the new cart is validated against
      // post-restock availability, not pre-restock).
      const revalidated = await prepareMobileCart(tx, tenantId, row.locationId, parsed.items, tenantTaxConfig, { checkStock: true, lineStockLocationIds });
      await deductInvoiceStock(tx, {
        tenantId,
        employeeId,
        storefrontId: row.locationId,
        lines: revalidated.stockMovementRows.map((movement) => ({
          productId: movement.productId,
          quantity: -movement.quantityChange,
          stockLocationId: movement.stockLocationId,
        })),
        referenceId: id,
        now,
      });

      return { id };
    },
    { timeoutMs: 15_000 },
  );
}

/** The storefront an employee may take invoice payments for — their own branch, unless they're a
 * Super Admin (null = any). Same scope rule as everywhere else (session.isSuperAdmin ? null :
 * branchId), resolved from the employee's role so every payment path shares it. */
export async function paymentStorefrontScope(tx: Prisma.TransactionClient, employeeId: string): Promise<string | null> {
  const employee = await tx.employee.findUniqueOrThrow({ where: { id: employeeId }, select: { branchId: true, roleId: true } });
  if (!employee.branchId) return null;
  const role = employee.roleId ? await tx.role.findUnique({ where: { id: employee.roleId }, select: { isSuperAdmin: true } }) : null;
  return role?.isSuperAdmin ? null : employee.branchId;
}

/** Custom profile feature "superAdminPayments": only a Super Admin records a payment on an existing
 * invoice. Money taken when an order is placed (cash before delivery) is the order's own initial
 * payment, created with its invoice, and never comes through here. */
async function assertMayRecordPayment(tx: Prisma.TransactionClient, tenantId: string, employeeId: string): Promise<void> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  if (!hasProfileFeature(tenant?.customProfiles, "superAdminPayments")) return;
  const employee = await tx.employee.findUnique({ where: { id: employeeId }, select: { roleId: true } });
  const role = employee?.roleId ? await tx.role.findUnique({ where: { id: employee.roleId }, select: { isSuperAdmin: true } }) : null;
  if (!role?.isSuperAdmin) throw new HttpError(403, "Only a Super Admin records payments on invoices at this business");
}

/** Exported for mobile-customers-service.ts's collectCustomerPayment, which spreads one customer
 * payment across several invoices through this same path. `payment.id` lets that caller fix the
 * payment entry's id so a retried request can recognise what it already applied. */
export async function applyPayment(
  tx: Prisma.TransactionClient,
  tenantId: string,
  employeeId: string,
  saleId: string,
  payment: {
    id?: string;
    paymentMethodId: string;
    amountCents: number;
    reference: string | null;
    notes: string | null;
    /** Withholding VAT the customer kept with this payment (lib/withholding-vat.ts); 0/absent = none. */
    withholding?: { amountCents: number; certificate: string | null };
  },
  /** Set by the forms that have a verify step; without it (customer collect) strict isn't enforced. */
  mpesa?: { claimKey: string | undefined },
  notices?: InvoicePaymentNotice[],
): Promise<MobileInvoiceResult> {
  // One payment on this invoice at a time (four server copies), so a double tap can't slip past the
  // repeat check below.
  await assertMayRecordPayment(tx, tenantId, employeeId);
  await tx.$executeRaw`SELECT 1 FROM "sales" WHERE "id" = ${saleId} FOR UPDATE`;
  const row = await requireInvoiceRow(tx, tenantId, saleId);
  // Branch staff only complete their own storefront's invoices — every payment path (record
  // payment, mark paid, customer collect) comes through here.
  const scope = await paymentStorefrontScope(tx, employeeId);
  if (scope && row.locationId !== scope) throw new HttpError(403, "You can only take payments for your own storefront's invoices");
  if (row.paymentStatus === "cancelled") throw new HttpError(400, "This invoice has been cancelled");
  // A second tap (same amount, method and reference within a minute) is the first payment again, not
  // new money. Customer collect passes its own ids and checks repeats itself.
  if (!payment.id && isRepeatPayment(row.payments as unknown as SalePayment[], payment)) return { id: saleId };
  if (row.balanceDueCents <= 0) throw new HttpError(400, "This invoice is already fully paid");
  const withheldCents = payment.withholding?.amountCents ?? 0;
  if (withheldCents > 0) {
    if (hasWithholding(row.payments)) throw new HttpError(400, "Withholding VAT has already been taken on this invoice");
    const customer = row.customerId ? await tx.customer.findUnique({ where: { id: row.customerId }, select: { withholdsVat: true } }) : null;
    if (!customer?.withholdsVat) throw new HttpError(400, "This customer isn't set to withhold VAT");
  }
  if (payment.amountCents + withheldCents > row.balanceDueCents) {
    throw new HttpError(
      400,
      withheldCents > 0
        ? `The payment and the withholding VAT together exceed the outstanding balance of ${(row.balanceDueCents / 100).toFixed(2)}`
        : `Amount exceeds the outstanding balance of ${(row.balanceDueCents / 100).toFixed(2)}`,
    );
  }

  const method = await requireActivePaymentMethod(tx, tenantId, payment.paymentMethodId);
  if (method.requiresReference && !payment.reference) {
    throw new HttpError(400, `${method.name} requires a reference number`);
  }

  const employee = await tx.employee.findUniqueOrThrow({ where: { id: employeeId } });
  const existingPayments = row.payments as unknown as SalePayment[];
  const now = new Date();
  const newPayment: SalePayment = {
    id: payment.id ?? `payment_${randomUUID()}`,
    paymentMethodId: method.id,
    paymentMethodName: method.name,
    amountCents: payment.amountCents,
    reference: payment.reference,
    receivedBy: employeeId,
    receivedByName: `${employee.firstName} ${employee.lastName}`.trim(),
    receivedAt: now.toISOString(),
    notes: payment.notes,
  };
  // Withheld VAT settles its share of the invoice as its own entry, never as money received.
  const withholdingEntry: SalePayment | null =
    withheldCents > 0
      ? {
          id: `${newPayment.id}_wht`,
          paymentMethodId: WITHHOLDING_VAT_METHOD_ID,
          paymentMethodName: WITHHOLDING_VAT_METHOD_NAME,
          amountCents: withheldCents,
          reference: payment.withholding?.certificate || null,
          receivedBy: employeeId,
          receivedByName: newPayment.receivedByName,
          receivedAt: newPayment.receivedAt,
          notes: null,
        }
      : null;
  const payments = [...existingPayments, ...(withholdingEntry ? [withholdingEntry] : []), newPayment];

  const amountPaidCents = payments.reduce((sum, entry) => sum + entry.amountCents, 0);
  // Credit notes already took their share off what's owed (lib/credit-note.ts).
  const balanceDueCents = invoiceBalanceCents(row.grandTotalCents, amountPaidCents, await creditedValueForSale(tx, tenantId, saleId));
  const paymentStatus = computePaymentStatus({ balanceDueCents, amountPaidCents, dueDate: row.dueDate, cancelled: false });
  const mpesaVerifications = await buildSaleVerifications(tx, {
    tenantId,
    locationId: row.locationId,
    saleId,
    claimKey: mpesa?.claimKey,
    entries: [{ paymentMethodId: method.id, reference: payment.reference }],
    existing: row.mpesaVerifications,
    enforce: mpesa !== undefined,
  });

  await tx.sale.update({
    where: { id: saleId },
    // syncedAt must be set explicitly on every mobile-originated update — see updateInvoice's own
    // comment on this exact bug class.
    // deviceId too: DESKTOP's push treats a row still stamped with ITS OWN deviceId as "my own
    // version" and skips the conflict check, so a desktop holding a stale copy of this invoice could
    // otherwise silently overwrite the payment just recorded here.
    data: {
      payments,
      amountPaidCents,
      balanceDueCents,
      paymentStatus,
      ...(mpesaVerifications ? { mpesaVerifications: mpesaVerifications as unknown as Prisma.InputJsonValue } : {}),
      deviceId: OWNER_APP_DEVICE_ID,
      localUpdatedAt: now,
      syncedAt: now,
    },
  });

  notices?.push({ saleId, payment: newPayment });
  return { id: saleId };
}

/** Appends a payment to the invoice's history and recalculates the outstanding balance and status. */
export async function recordPayment(tenantId: string, employeeId: string, saleId: string, input: unknown): Promise<MobileInvoiceResult> {
  const parsed: MobileRecordPaymentInput = mobileRecordPaymentSchema.parse(input);
  const notices: InvoicePaymentNotice[] = [];
  const result = await withTenantContext(tenantId, (tx) =>
    applyPayment(tx, tenantId, employeeId, saleId, {
      paymentMethodId: parsed.paymentMethodId,
      amountCents: parsed.amountCents,
      reference: parsed.reference?.trim() || null,
      notes: parsed.notes?.trim() || null,
      withholding: parsed.withheldVatCents ? { amountCents: parsed.withheldVatCents, certificate: parsed.withholdingCertificate?.trim() || null } : undefined,
    }, { claimKey: parsed.mpesaClaimKey }, notices),
  );
  notifyInvoicePayments(tenantId, notices);
  return result;
}

/** The KRA withholding certificate number, added to an invoice's withholding VAT entry once the
 * customer sends it (it usually comes weeks after the payment). */
export async function setWithholdingCertificate(tenantId: string, employeeId: string, saleId: string, certificate: string): Promise<MobileInvoiceResult> {
  return withTenantContext(tenantId, async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "sales" WHERE "id" = ${saleId} FOR UPDATE`;
    const row = await requireInvoiceRow(tx, tenantId, saleId);
    const scope = await paymentStorefrontScope(tx, employeeId);
    if (scope && row.locationId !== scope) throw new HttpError(403, "You can only change your own storefront's invoices");
    const payments = row.payments as unknown as SalePayment[];
    if (!payments.some(isWithholdingPayment)) throw new HttpError(400, "This invoice has no withholding VAT");
    const now = new Date();
    await tx.sale.update({
      where: { id: saleId },
      data: {
        payments: payments.map((p) => (isWithholdingPayment(p) ? { ...p, reference: certificate.trim() || null } : p)) as unknown as Prisma.InputJsonValue,
        deviceId: OWNER_APP_DEVICE_ID,
        localUpdatedAt: now,
        syncedAt: now,
      },
    });
    return { id: saleId };
  });
}

/** Records a final payment for the exact remaining balance, keeping the payment ledger complete. */
export async function markPaid(tenantId: string, employeeId: string, saleId: string, input: unknown): Promise<MobileInvoiceResult> {
  const parsed: MobileMarkPaidInput = mobileMarkPaidSchema.parse(input);
  const notices: InvoicePaymentNotice[] = [];
  const result = await withTenantContext(tenantId, async (tx) => {
    const row = await requireInvoiceRow(tx, tenantId, saleId);
    // The rest in cash, after any withholding VAT the customer kept.
    const withheld = parsed.withheldVatCents ?? 0;
    if (withheld >= row.balanceDueCents) throw new HttpError(400, "The withholding VAT can't be the whole balance: record it with a payment");
    return applyPayment(tx, tenantId, employeeId, saleId, {
      paymentMethodId: parsed.paymentMethodId,
      amountCents: row.balanceDueCents - withheld,
      reference: parsed.reference?.trim() || null,
      notes: parsed.notes?.trim() || null,
      withholding: withheld ? { amountCents: withheld, certificate: parsed.withholdingCertificate?.trim() || null } : undefined,
    }, { claimKey: parsed.mpesaClaimKey }, notices);
  });
  notifyInvoicePayments(tenantId, notices);
  return result;
}

const PENDING_APPROVAL = "pending_approval";

async function assertNoPendingCancellation(tx: Prisma.TransactionClient, tenantId: string, saleId: string): Promise<void> {
  const pending = await tx.invoiceCancellation.findFirst({ where: { tenantId, saleId, status: PENDING_APPROVAL } });
  if (pending) throw new HttpError(400, "This invoice already has a cancellation request awaiting approval");
}

/** The "Cancel Invoice" button — self-approved, effective immediately. Still creates a real
 * invoice_cancellations row (status inserted straight as "approved") rather than skipping the table
 * entirely, matching DESKTOP's own cancelInvoiceDirect — this and requestInvoiceCancel/
 * approveInvoiceCancel below share one audit trail. Gated by the SAME "approvals":"approve"
 * permission DESKTOP requires (not "sales":"edit") — cancelling outright with no approval step is
 * only as safe as approving someone else's request would be. */
export async function cancelInvoice(tenantId: string, employeeId: string, saleId: string, reason: string | undefined): Promise<MobileInvoiceResult> {
  return withTenantContext(
    tenantId,
    async (tx) => {
      const row = await requireInvoiceRow(tx, tenantId, saleId);
      if (row.paymentStatus === "cancelled") throw new HttpError(400, "This invoice is already cancelled");
      await assertNoPendingCancellation(tx, tenantId, saleId);
      await assertNoCreditNotes(tx, tenantId, saleId, "cancelled");

      const items = row.items as unknown as StoredStockLine[];
      const now = new Date();
      const cancellationId = `invoice_cancel_${randomUUID()}`;

      await restockInvoiceStock(tx, {
        tenantId,
        employeeId,
        sale: row,
        items,
        referenceType: "invoice_cancellation",
        referenceId: cancellationId,
        now,
      });

      await tx.invoiceCancellation.create({
        data: {
          id: cancellationId,
          tenantId,
          deviceId: OWNER_APP_DEVICE_ID,
          saleId,
          status: "approved",
          reason: reason?.trim() || "Cancelled by staff",
          notes: null,
          requestedBy: employeeId,
          requestedAt: now,
          approvedBy: employeeId,
          approvedAt: now,
          localCreatedAt: now,
          localUpdatedAt: now,
        },
      });
      await tx.sale.update({ where: { id: saleId }, data: { paymentStatus: "cancelled", deviceId: OWNER_APP_DEVICE_ID, localUpdatedAt: now, syncedAt: now } });

      return { id: saleId };
    },
    { timeoutMs: 15_000 },
  );
}

/** A cashier's request to cancel an invoice — gated by "sales":"edit" (the permission a normal
 * Cashier already has), not "approvals":"approve". Nothing changes — stock and money both stay
 * exactly as they are — until a manager approves it. Matches DESKTOP's own requestInvoiceCancel. */
export async function requestInvoiceCancel(tenantId: string, employeeId: string, saleId: string, reason: string, notes: string | undefined): Promise<MobileInvoiceResult> {
  return withTenantContext(tenantId, async (tx) => {
    const row = await requireInvoiceRow(tx, tenantId, saleId);
    if (row.paymentStatus === "cancelled") throw new HttpError(400, "This invoice is already cancelled");
    await assertNoPendingCancellation(tx, tenantId, saleId);
    await assertNoCreditNotes(tx, tenantId, saleId, "cancelled");

    const now = new Date();
    await tx.invoiceCancellation.create({
      data: {
        id: `invoice_cancel_${randomUUID()}`,
        tenantId,
        deviceId: OWNER_APP_DEVICE_ID,
        saleId,
        status: PENDING_APPROVAL,
        reason: reason.trim(),
        notes: notes?.trim() || null,
        requestedBy: employeeId,
        requestedAt: now,
        approvedBy: null,
        approvedAt: null,
        localCreatedAt: now,
        localUpdatedAt: now,
      },
    });
    return { id: saleId };
  });
}

export type MobilePendingCancellation = {
  id: string;
  saleId: string;
  invoiceNumber: string | null;
  saleGrandTotalCents: number;
  locationName: string;
  reason: string;
  notes: string | null;
  requestedByName: string;
  requestedAt: string;
  currency: string;
};

/** Backs the Owner App's Approvals tab — every invoice-cancellation request still awaiting a
 * decision, tenant-wide (not location-filtered — an approver needs to see requests from every
 * storefront, same as DESKTOP's own ApprovalsRoute). */
export async function listPendingInvoiceCancellations(tenantId: string): Promise<MobilePendingCancellation[]> {
  const { prisma } = await import("../prisma.js");
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { currency: true } });

  return withTenantContext(tenantId, async (tx) => {
    const pending = await tx.invoiceCancellation.findMany({
      where: { tenantId, status: PENDING_APPROVAL },
      orderBy: { requestedAt: "asc" },
    });
    if (pending.length === 0) return [];

    const saleIds = [...new Set(pending.map((p) => p.saleId))];
    const employeeIds = [...new Set(pending.map((p) => p.requestedBy))];
    const [sales, employees] = await Promise.all([
      tx.sale.findMany({ where: { id: { in: saleIds } }, select: { id: true, invoiceNumber: true, grandTotalCents: true, locationId: true } }),
      tx.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, firstName: true, lastName: true } }),
    ]);
    const saleById = new Map(sales.map((s) => [s.id, s]));
    const locationIds = [...new Set(sales.map((s) => s.locationId))];
    const locations = await tx.location.findMany({ where: { id: { in: locationIds } }, select: { id: true, locationName: true } });
    const locationNameById = new Map(locations.map((l) => [l.id, l.locationName]));
    const employeeNameById = new Map(employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]));

    return pending
      .map((row) => {
        const sale = saleById.get(row.saleId);
        if (!sale) return null;
        return {
          id: row.id,
          saleId: row.saleId,
          invoiceNumber: sale.invoiceNumber,
          saleGrandTotalCents: sale.grandTotalCents,
          locationName: locationNameById.get(sale.locationId) ?? "—",
          reason: row.reason,
          notes: row.notes,
          requestedByName: employeeNameById.get(row.requestedBy) ?? "—",
          requestedAt: row.requestedAt.toISOString(),
          currency: tenant.currency as string,
        };
      })
      .filter((row): row is MobilePendingCancellation => row !== null);
  });
}

async function requirePendingCancellation(tx: Prisma.TransactionClient, tenantId: string, id: string) {
  const row = await tx.invoiceCancellation.findUnique({ where: { id } });
  if (!row || row.tenantId !== tenantId) throw new NotFoundError("Cancellation request not found");
  if (row.status !== PENDING_APPROVAL) throw new HttpError(400, "This request has already been decided");
  return row;
}

/** Manager approval: restocks every eligible item and marks both the request and the invoice
 * decided, matching DESKTOP's own approveInvoiceCancel. Gated by "approvals":"approve" at the
 * route level. */
export async function approveInvoiceCancel(tenantId: string, employeeId: string, id: string, notes: string | undefined): Promise<MobileInvoiceResult> {
  return withTenantContext(
    tenantId,
    async (tx) => {
      const cancellationRow = await requirePendingCancellation(tx, tenantId, id);
      const saleRow = await requireInvoiceRow(tx, tenantId, cancellationRow.saleId);
      await assertNoCreditNotes(tx, tenantId, cancellationRow.saleId, "cancelled");

      const items = saleRow.items as unknown as StoredStockLine[];
      const now = new Date();
      await restockInvoiceStock(tx, {
        tenantId,
        employeeId,
        sale: saleRow,
        items,
        referenceType: "invoice_cancellation",
        referenceId: id,
        now,
      });

      await tx.sale.update({ where: { id: cancellationRow.saleId }, data: { paymentStatus: "cancelled", deviceId: OWNER_APP_DEVICE_ID, localUpdatedAt: now, syncedAt: now } });
      await tx.invoiceCancellation.update({
        where: { id },
        data: { status: "approved", approvedBy: employeeId, approvedAt: now, notes: notes?.trim() || cancellationRow.notes, deviceId: OWNER_APP_DEVICE_ID, localUpdatedAt: now, syncedAt: now },
      });

      return { id: cancellationRow.saleId };
    },
    { timeoutMs: 15_000 },
  );
}

/** Manager rejection: the invoice and its stock are untouched — only the request itself is marked
 * decided, matching DESKTOP's own rejectInvoiceCancel. */
export async function rejectInvoiceCancel(tenantId: string, employeeId: string, id: string, notes: string | undefined): Promise<MobileInvoiceResult> {
  return withTenantContext(tenantId, async (tx) => {
    const cancellationRow = await requirePendingCancellation(tx, tenantId, id);
    const now = new Date();
    await tx.invoiceCancellation.update({
      where: { id },
      data: { status: "rejected", approvedBy: employeeId, approvedAt: now, notes: notes?.trim() || cancellationRow.notes, deviceId: OWNER_APP_DEVICE_ID, localUpdatedAt: now, syncedAt: now },
    });
    return { id: cancellationRow.saleId };
  });
}
