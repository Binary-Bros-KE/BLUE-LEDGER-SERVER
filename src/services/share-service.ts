import type { Prisma } from "@prisma/client";
import { presentDocumentPrices } from "../lib/document-prices.js";
import { redactDocumentStorefront } from "../lib/document-privacy.js";
import { creditedValueForSale } from "../lib/invoice-credit.js";
import { randomBytes } from "node:crypto";
import { hasProfileFeature, softwareRelabeler } from "../lib/custom-profiles.js";
import { SOFTWARE_PHRASES } from "../lib/relabel-phrases.generated.js";
import { displayLine } from "../lib/product-units.js";
import { env } from "../env.js";
import { formatDocumentDate, formatDocumentDateTime } from "../lib/document-date.js";
import { HttpError, NotFoundError } from "../lib/http-error.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import { createShareLinkSchema } from "../schemas/share.js";
import {
  computeAddedTaxCents,
  computeTaxBreakdown,
  taxBreakdownLabel,
  withTaxableServiceCharges,
  type ServiceChargeTaxType,
  type TaxableServiceCharge,
  type TaxBreakdownEntry,
} from "../lib/tax-breakdown.js";
import { groupItemsBySections } from "../lib/document-sections.js";

const SHARE_LINK_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000; // ~1 year, matching the user's own ask

/** "credit_note": entityId is the sale_returns id (see buildSharedCreditNote). */
type ShareEntity = "sale" | "quotation" | "sale_delivery" | "quotation_delivery" | "customer_statement" | "credit_note";
export type SharedResult = SharedDocumentResult | SharedDeliveryNoteResult | SharedStatementResult | SharedCreditNoteResult;

const NOT_FOUND_MESSAGE: Record<ShareEntity, string> = {
  sale: "Receipt/invoice not found",
  quotation: "Quotation not found",
  sale_delivery: "Delivery note not found",
  quotation_delivery: "Delivery note not found",
  customer_statement: "Customer not found",
  credit_note: "Credit note not found",
};

export async function createShareLink(input: unknown): Promise<{ url: string; message: string }> {
  const parsed = createShareLinkSchema.parse(input);

  const { doc, message } = await buildShareable(parsed.entity, parsed.tenantId, parsed.entityId);
  if (!doc) {
    throw new NotFoundError(NOT_FOUND_MESSAGE[parsed.entity]);
  }

  // 12 random bytes -> 16 base64url characters — short, URL-safe, unguessable (96 bits of
  // entropy). This row is the ONLY thing standing between an anonymous visitor and the document —
  // deliberately not RLS-protected (see ShareLink's own schema comment for why).
  const token = randomBytes(12).toString("base64url");
  await prisma.shareLink.create({
    data: {
      id: token,
      tenantId: parsed.tenantId,
      entity: parsed.entity,
      entityId: parsed.entityId,
      expiresAt: new Date(Date.now() + SHARE_LINK_LIFETIME_MS),
    },
  });

  const url = `${env.SHARE_APP_BASE_URL}/r/${token}`;
  // A custom profile's own wording (lib/custom-profiles.ts) in the message; the document's data stays as stored.
  const { customProfiles } = await prisma.tenant.findUniqueOrThrow({ where: { id: parsed.tenantId }, select: { customProfiles: true } });
  const relabel = softwareRelabeler(customProfiles, SOFTWARE_PHRASES);
  return { url, message: relabel(message(url, parsed.includePreview)) };
}

/** A shared document plus the business's custom profiles (lib/custom-profiles.ts), so the public
 * page and its print/download show the business's own wording. */
export type SharedResultWithProfiles = SharedResult & { customProfiles: string[] };

export async function getSharedDocument(token: string): Promise<SharedResultWithProfiles> {
  const link = await prisma.shareLink.findUnique({ where: { id: token } });
  if (!link || link.expiresAt.getTime() < Date.now()) {
    throw new HttpError(410, "This link has expired or is no longer valid.");
  }

  const { doc } = await buildShareable(link.entity as ShareEntity, link.tenantId, link.entityId);
  if (!doc) throw new NotFoundError("Document not found");
  const { customProfiles } = await prisma.tenant.findUniqueOrThrow({ where: { id: link.tenantId }, select: { customProfiles: true } });
  return { ...doc, customProfiles };
}

/** Single dispatch point shared by both the mint and the resolve path, so a link can never be
 * minted for a document type it can't later be resolved as. `message` is a thunk (not the built
 * string) so getSharedDocument — which never needs the WhatsApp/email text — doesn't pay for it.
 * Takes `includePreview` at CALL time (not build time) since only createShareLink ever needs it —
 * getSharedDocument never calls the thunk at all. */
async function buildShareable(
  entity: ShareEntity,
  tenantId: string,
  entityId: string,
): Promise<{ doc: SharedResult | null; message: (url: string, includePreview: boolean) => string }> {
  if (entity === "sale_delivery" || entity === "quotation_delivery") {
    const doc = await buildSharedDeliveryNote(tenantId, entity === "sale_delivery" ? "sale" : "quotation", entityId);
    return { doc, message: (url, includePreview) => (doc ? buildDeliveryShareMessage(doc, url, includePreview) : "") };
  }
  if (entity === "customer_statement") {
    // entityId is the customerId here, not a Sale/Quotation id — there's no document row to key by,
    // the statement is recomputed live from that customer's own invoices (see buildSharedStatement).
    const doc = await buildSharedStatement(tenantId, entityId);
    return { doc, message: (url, includePreview) => (doc ? buildStatementShareMessage(doc, url, includePreview) : "") };
  }
  if (entity === "credit_note") {
    const doc = await buildSharedCreditNote(tenantId, entityId);
    return { doc, message: (url, includePreview) => (doc ? buildCreditNoteShareMessage(doc, url, includePreview) : "") };
  }
  const doc = await buildSharedDocument(tenantId, entity, entityId);
  return { doc, message: (url, includePreview) => (doc ? buildShareMessage(doc, url, includePreview) : "") };
}

export type SharedCreditNoteResult = {
  documentKind: "credit_note";
  businessName: string;
  physicalAddress: string | null;
  primaryPhone: string | null;
  currency: string;
  creditNoteNumber: string;
  issuedAt: string;
  againstKind: "invoice" | "receipt";
  againstNumber: string | null;
  customerName: string | null;
  reason: string;
  approvedByName: string | null;
  items: Array<{ name: string; quantity: number; unitPriceCents: number; lineTotalCents: number }>;
  totalCents: number;
  /** Taken off what the customer still owed (invoice credit notes). */
  balanceReductionCents: number;
  /** Paid back to the customer. */
  refundCents: number;
  /** For an invoice: what's still owed now. */
  invoiceBalanceCents: number | null;
};

type CreditNoteItem = { productId: string; quantity: number; unitPriceCents: number; lineTotalCents: number };

/** A credit note (an approved return with a CN number — DESKTOP's getCreditNote) for the share page
 * and its PDF. Null until it has a number, so a link can never show a still-pending request. */
export async function buildSharedCreditNote(tenantId: string, returnId: string): Promise<SharedCreditNoteResult | null> {
  const tenantRow = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { customProfiles: true, name: true, physicalAddress: true, contactPhone: true, currency: true },
  });
  if (!tenantRow) return null;

  return withTenantContext(tenantId, async (tx) => {
    const ret = await tx.saleReturn.findUnique({ where: { id: returnId } });
    if (!ret || ret.tenantId !== tenantId || ret.status !== "approved" || !ret.creditNoteNumber) return null;
    const sale = await tx.sale.findUnique({ where: { id: ret.saleId } });
    if (!sale) return null;
    const items = Array.isArray(ret.items) ? (ret.items as unknown as CreditNoteItem[]) : [];
    const [products, customer, approver] = await Promise.all([
      tx.product.findMany({ where: { id: { in: items.map((item) => item.productId) } }, select: { id: true, name: true } }),
      sale.customerId ? tx.customer.findUnique({ where: { id: sale.customerId }, select: { name: true } }) : null,
      ret.approvedBy ? tx.employee.findUnique({ where: { id: ret.approvedBy }, select: { firstName: true, lastName: true } }) : null,
    ]);
    const nameById = new Map(products.map((product) => [product.id, product.name]));
    const totalCents = items.reduce((sum, item) => sum + item.lineTotalCents, 0);
    const refundCents = ret.refundCents ?? totalCents;
    return redactDocumentStorefront({
      documentKind: "credit_note",
      businessName: tenantRow.name,
      physicalAddress: tenantRow.physicalAddress,
      primaryPhone: tenantRow.contactPhone,
      currency: tenantRow.currency,
      creditNoteNumber: ret.creditNoteNumber,
      issuedAt: (ret.approvedAt ?? ret.localUpdatedAt).toISOString(),
      againstKind: sale.invoiceNumber ? "invoice" : "receipt",
      againstNumber: sale.invoiceNumber ?? sale.receiptNumber,
      customerName: customer?.name ?? null,
      reason: ret.reason,
      approvedByName: approver ? `${approver.firstName} ${approver.lastName}`.trim() : null,
      items: items.map((item) => ({
        name: nameById.get(item.productId) ?? "Item",
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        lineTotalCents: item.lineTotalCents,
      })),
      totalCents,
      balanceReductionCents: totalCents - refundCents,
      refundCents,
      invoiceBalanceCents: sale.invoiceNumber ? sale.balanceDueCents : null,
    } satisfies SharedCreditNoteResult, tenantRow.customProfiles);
  });
}

function buildCreditNoteShareMessage(doc: SharedCreditNoteResult, url: string, includePreview: boolean): string {
  const dateLabel = new Date(doc.issuedAt).toLocaleDateString();
  if (!includePreview) return buildCompactShareMessage("🧾", "Credit Note", doc.creditNoteNumber, dateLabel, url);
  const money = (cents: number) => formatMoney(cents, doc.currency);
  const lines: string[] = [];
  lines.push("🧾 *CREDIT NOTE*");
  lines.push("");
  if (doc.businessName) lines.push(`*${doc.businessName}*`);
  if (doc.primaryPhone) lines.push(doc.primaryPhone);
  lines.push(SEPARATOR);
  lines.push(`Credit Note: ${doc.creditNoteNumber}`);
  lines.push(`Against ${doc.againstKind === "invoice" ? "Invoice" : "Receipt"}: ${doc.againstNumber ?? "-"}`);
  lines.push(`Date: ${dateLabel}`);
  lines.push(SEPARATOR);
  for (const item of doc.items) lines.push(`${item.quantity} x ${item.name} — ${money(item.lineTotalCents)}`);
  lines.push(SEPARATOR);
  lines.push(`*Total Credited: ${money(doc.totalCents)}*`);
  if (doc.refundCents > 0) lines.push(`Refunded: ${money(doc.refundCents)}`);
  if (doc.invoiceBalanceCents !== null) lines.push(`Invoice Balance Now: ${money(doc.invoiceBalanceCents)}`);
  lines.push("");
  lines.push(`View: ${url}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Shared document view model — ported from DESKTOP's shared/lib/receipt.ts (buildReceiptViewModel)
// and printer-service.ts (resolveDocumentBusiness), extended with the small invoice/quotation-only
// fields. Sale.items/Quotation.items are JSON blobs without a productName (see
// mobile-metrics-service.ts's own note on this) — resolved here via a Product lookup, same pattern.
// Used by BOTH createShareLink (to build the WhatsApp/email message) and getSharedDocument (to
// render the public page) — one source of truth, so the two can never disagree on the numbers.
// ---------------------------------------------------------------------------------------------

/** "Travel Mug — Red" for a shared-stock variant line; the plain name otherwise. */
function withVariant(name: string, variantLabel: string | null | undefined): string {
  return variantLabel ? `${name} — ${variantLabel}` : name;
}

export type PricedDocumentKind = "receipt" | "invoice" | "quotation";

export type SharedLineItem = {
  name: string;
  /** Null for service-charge/delivery-fee lines (buildExtraLines) — those aren't real products. */
  sku: string | null;
  quantity: number;
  unitPriceCents: number;
  discountAmountCents: number;
  taxAmountCents: number;
  lineTotalCents: number;
  /** Client request: groups this line under a named section (e.g. "Lighting") on the printed
   * document — null for every service-charge/delivery-fee line (buildExtraLines) and for any real
   * product line that never opted into a section. See DESKTOP's SaleItem["sectionLabel"] (shared/
   * types/sale.ts) — the same concept, carried through the items JSONB column unchanged. */
  sectionLabel: string | null;
};

export type { TaxBreakdownEntry } from "../lib/tax-breakdown.js";

/** One titled free-text block below an invoice/quotation's items (e.g. "Installation
 * Instructions") — see DESKTOP's NotesSection (shared/lib/document-sections.ts), the identical
 * concept, carried through the notesSections JSONB column unchanged. */
export type SharedNotesSection = {
  title: string;
  body: string;
};

export type SharedPayment = {
  receivedAt: string;
  paymentMethodName: string;
  reference: string | null;
  receivedByName: string;
  amountCents: number;
};

export type SharedDocumentResult = {
  customProfiles?: string[];
  documentKind: PricedDocumentKind;
  businessName: string;
  physicalAddress: string | null;
  primaryPhone: string | null;
  receiptHeader: string | null;
  receiptFooter: string | null;
  currency: string;
  documentNumber: string | null;
  dateLabel: string;
  employeeName: string;
  branchName: string;
  customerName: string | null;
  /** The tenant's own KRA PIN — shown as "Our VAT No." on the invoice PDF only. See
   * document-html.ts's buildInvoiceDocumentHtml. */
  businessKraPin: string | null;
  /** The customer's own KRA PIN, if on file — shown as "Your VAT No." on the invoice PDF only. */
  customerKraPin: string | null;
  items: SharedLineItem[];
  extraLines: SharedLineItem[];
  subtotalCents: number;
  discountAmountCents: number;
  /** Reporting-only — grandTotalCents is the frozen value DESKTOP already computed correctly for
   * whichever tax mode was active per line at creation time. See taxBreakdown for the printable
   * category breakdown. */
  taxAmountCents: number;
  /** The subset of taxAmountCents that was actually ADDED to reach grandTotalCents (exclusive-priced
   * lines only) — see computeAddedTaxCents' own doc comment. What the "Total Tax" summary row shows. */
  addedTaxCents: number;
  taxBreakdown: TaxBreakdownEntry[];
  /** Whether the Tax Breakdown section should actually render — see the Sale/Quotation Prisma
   * model's own doc comment. taxBreakdown itself is always computed regardless. */
  includeTaxBreakdown: boolean;
  /** Whether this document shows ANY shop OR staff identity — see the Sale/Quotation Prisma model's
   * own doc comment on includeBusinessInfo. Per the client's own explicit correction, cashier/
   * employee name is off-limits here too, not just the shop's ("if we want to see who made the sale
   * we can just look up the sale"). When false, businessName has already been replaced with a
   * generic heading and every other identity field (address/phone/header/footer/KRA PIN) is null —
   * document-html.ts/DocumentView.tsx/DocumentDetailModal.tsx render those with no extra branching.
   * employeeName/branchName are NOT stripped here (kept for whatever internal/admin use might still
   * want them) — each of the four consumers (those three plus the WhatsApp text share) instead
   * checks this flag itself before rendering its own "Served by X [· Branch: Y]" line/column. */
  includeBusinessInfo: boolean;
  /** Whether this sale/quotation has a delivery note attached — the one signal mobile needs to decide
   * whether to show a "View Delivery Note" action, without a separate per-list-type field. See
   * buildSharedDeliveryNote for the actual delivery-note content. */
  hasDeliveryNote: boolean;
  /** Null when hasDeliveryNote is false — otherwise the delivery's own isDelivered flag, so mobile
   * can show a Delivered/Pending pill without a second fetch. */
  deliveryIsDelivered: boolean | null;
  vatRatePercent: number;
  grandTotalCents: number;
  paymentMethodName: string | null;
  paymentReference: string | null;
  amountReceivedCents: number | null;
  changeGivenCents: number | null;
  /** Full payment history — only invoices show this as a table; receipts/quotations leave it empty
   * and keep using the single-payment fields above (paymentMethodName/amountReceivedCents/etc). */
  payments: SharedPayment[];
  /** sale-only (null for quotations) — used by the letterhead PDF's "Transaction Type" field. */
  transactionType: string | null;
  /** invoiceNotes for a sale, notes for a quotation — same free-text field, different column name
   * per source table. */
  notes: string | null;
  /** Client request: any number of additional titled note blocks below notes — see
   * SharedNotesSection's own doc comment. Defaults to []. */
  notesSections: SharedNotesSection[];
  // invoice-only
  dueDate: string | null;
  balanceDueCents: number | null;
  /** What's been paid (invoices). Not Total − Balance: credit notes also take the balance down. */
  amountPaidCents: number | null;
  /** Approved credit notes on the invoice; Total − this − Paid = Balance. */
  creditedCents: number | null;
  paymentStatus: string | null;
  // quotation-only
  validUntil: string | null;
  quotationStatus: string | null;
};

/** Deliberately carries no fee/cost figures — mirrors DESKTOP's own DeliveryNoteViewModel
 * (shared/lib/delivery-note.ts), which excludes pricing on purpose since this is meant to be handed
 * to a rider/recipient, not treated as a financial document. */
/** One line of goods on a delivery note. `detail` is "Brand / Category" (whichever are set). */
export type DeliveryGoodsLine = { name: string; detail: string | null; quantity: string };

export type SharedDeliveryNoteResult = {
  documentKind: "delivery_note";
  businessName: string;
  physicalAddress: string | null;
  primaryPhone: string | null;
  deliveryNoteNumber: string;
  sourceDocumentLabel: string;
  sourceDocumentNumber: string | null;
  dateLabel: string;
  recipientName: string;
  country: string | null;
  town: string | null;
  deliveryAddress: string;
  deliveryNotes: string | null;
  riderName: string | null;
  riderPhone: string | null;
  riderCompany: string | null;
  riderVehicleDescription: string | null;
  /** The goods it carries: name and quantity, never a price (detail is always null now). */
  goods: DeliveryGoodsLine[];
  /** The document's customer (the recipient may be someone else). */
  customerName: string | null;
  /** A Customer Order Request's planned delivery date (YYYY-MM-DD), when it has one. */
  plannedDeliveryDate: string | null;
  /** Logistic Details entered when the goods were dispatched (custom profile feature "formDeliveryNote"). */
  logistics: { mode?: string; vehicleNo?: string; driverName?: string; deliveryDate?: string; deliveryTime?: string; customerPhone?: string; customerPhone2?: string; contactPhone?: string; contactPhone2?: string } | null;
  /** Riders going out with the main one, in full (delivery.otherRiderIds). */
  otherRiderDetails: Array<{ name: string; phone: string | null; company: string | null; vehicleDescription: string | null }>;
  isDelivered: boolean;
  deliveredAt: string | null;
};

export type SharedStatementInvoiceLine = {
  id: string;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  grandTotalCents: number;
  amountPaidCents: number;
  balanceDueCents: number;
  paymentStatus: string;
};

/** A customer's "Statement of Account" — every invoice they haven't fully paid off yet, across every
 * storefront (no single Location to resolve a per-storefront business override from, unlike every
 * other document here — businessName/etc. are always the tenant-wide default). Recomputed live from
 * Sale rows on every view, same as DESKTOP's own statement-service.ts — no table of its own. */
export type SharedStatementResult = {
  customProfiles?: string[];
  documentKind: "statement";
  businessName: string;
  physicalAddress: string | null;
  primaryPhone: string | null;
  currency: string;
  customerId: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  creditLimitCents: number | null;
  generatedAt: string;
  invoices: SharedStatementInvoiceLine[];
  totalInvoicedCents: number;
  totalPaidCents: number;
  totalOutstandingCents: number;
};

type RawItem = {
  productId: string;
  quantity: number;
  unitPriceCents: number;
  /** The unit it was sold in — see lib/product-units.ts. Absent on older lines. */
  unitCode?: string | null;
  unitFactor?: number | null;
  discountAmountCents: number;
  taxType: string;
  taxAmountCents: number;
  lineTotalCents: number;
  sectionLabel?: string | null;
  /** DESKTOP v99+: a shared-stock variant's name snapshot ("Red / XL") — appended to the product name. */
  variantLabel?: string | null;
};
// Client request: a service charge can now carry its own tax classification (see DESKTOP's
// shared/schemas/charges.ts ServiceChargeTaxType) — taxType/taxInclusive are optional here because
// a charge synced from a device that predates this feature won't have them; ?? "none"/?? null/?? 0
// below mirror DESKTOP's own sync-engine.ts fallbacks for the identical reason.
type RawServiceCharge = {
  name: string;
  feeCents: number;
  taxType?: ServiceChargeTaxType;
  taxInclusive?: boolean | null;
  taxAmountCents?: number;
  lineTotalCents?: number;
};
type RawPayment = { paymentMethodName: string; reference: string | null; receivedByName: string; receivedAt: string; amountCents: number };
type RawDelivery = {
  id: string;
  deliveryNoteNumber: string;
  riderId: string | null;
  otherRiderIds?: string[];
  logistics?: { mode?: string; vehicleNo?: string; driverName?: string; deliveryDate?: string; deliveryTime?: string; customerPhone?: string; customerPhone2?: string; contactPhone?: string; contactPhone2?: string } | null;
  recipientName: string;
  country: string | null;
  town: string | null;
  physicalAddress: string;
  notes: string | null;
  feeCents: number;
  isDelivered: boolean;
  deliveredAt: string | null;
} | null;

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** Ports DESKTOP's computePaymentStatus (shared/lib/invoice.ts) — derives live status from the
 * numbers rather than trusting a value that goes stale as the calendar moves past a due date.
 * Exported so mobile-sales-service.ts's invoice list doesn't need a third copy of this logic. */
export function computePaymentStatus(params: {
  balanceDueCents: number;
  amountPaidCents: number;
  dueDate: string | null;
  cancelled: boolean;
}): string {
  if (params.cancelled) return "cancelled";
  if (params.balanceDueCents <= 0) return "paid";
  if (params.dueDate && new Date(params.dueDate).getTime() < Date.now()) return "overdue";
  if (params.amountPaidCents > 0) return "partially_paid";
  return "unpaid";
}

/** Ports DESKTOP's computeQuotationStatus (shared/lib/quotation.ts) — rejected/converted are
 * terminal, otherwise a date past validUntil means expired regardless of the stored status.
 * Exported so mobile-quotations-service.ts's list doesn't need a second copy of this logic. */
export function computeQuotationStatus(params: { storedStatus: string; validUntil: string | null }): string {
  if (params.storedStatus === "rejected" || params.storedStatus === "converted") return params.storedStatus;
  // No expiry date set (client request) — the quotation never goes "expired" on its own.
  if (params.validUntil && new Date(params.validUntil).getTime() < Date.now()) return "expired";
  return params.storedStatus;
}

type TenantBusinessDefaults = { name: string; physicalAddress: string | null; contactPhone: string | null; currency: string };

/** Ports printer-service.ts's resolveDocumentBusiness — the document's own storefront overrides
 * the tenant-wide Business Profile defaults, falling back when the storefront hasn't set its own.
 * Tenant-level header/footer fields don't exist in the synced schema at all (only the Location-level
 * ones do) — a real gap, not something to silently paper over, so there's no tenant-wide fallback
 * here; a document whose storefront hasn't set its own header/footer just shows none, same as it
 * would locally in that same case.
 *
 * `documentKind` picks WHICH pair of header/footer columns applies — receipts, invoices, and
 * quotations each have their own now (see DESKTOP's printer-service.ts resolveDocumentBusiness for
 * the same three-way split); the returned field names stay receiptHeader/receiptFooter regardless
 * of kind purely because SharedDocumentResult/the WhatsApp message builder were already written
 * against those names before quotations/invoices got their own — they just mean "this document's
 * header/footer" now. */
/** "CASH RECEIPT"/"INVOICE"/"QUOTATION" replaces businessName as the printed heading when
 * Sale/Quotation["includeBusinessInfo"] is false — see that field's own doc comment
 * (schema.prisma). Ports DESKTOP's own GENERIC_RECEIPT_HEADING (shared/lib/receipt.ts) /
 * suppressBusinessInfo (printer-service.ts) — same three labels, same reasoning. */
const GENERIC_DOCUMENT_HEADING: Record<"receipt" | "invoice" | "quotation", string> = {
  receipt: "CASH RECEIPT",
  invoice: "INVOICE",
  quotation: "QUOTATION",
};

function resolveBusinessInfo(
  location: {
    locationName: string;
    physicalAddress: string | null;
    phone: string | null;
    receiptHeader: string | null;
    receiptFooter: string | null;
    invoiceHeader: string | null;
    invoiceFooter: string | null;
    quotationHeader: string | null;
    quotationFooter: string | null;
  } | null,
  tenant: TenantBusinessDefaults,
  documentKind: "receipt" | "invoice" | "quotation",
  includeBusinessInfo: boolean,
): {
  businessName: string;
  physicalAddress: string | null;
  primaryPhone: string | null;
  receiptHeader: string | null;
  receiptFooter: string | null;
  currency: string;
} {
  if (!includeBusinessInfo) {
    return {
      businessName: GENERIC_DOCUMENT_HEADING[documentKind],
      physicalAddress: null,
      primaryPhone: null,
      receiptHeader: null,
      receiptFooter: null,
      currency: tenant.currency,
    };
  }
  const [header, footer] =
    documentKind === "invoice"
      ? [location?.invoiceHeader, location?.invoiceFooter]
      : documentKind === "quotation"
        ? [location?.quotationHeader, location?.quotationFooter]
        : [location?.receiptHeader, location?.receiptFooter];
  return {
    businessName: location?.locationName ?? tenant.name,
    physicalAddress: location?.physicalAddress ?? tenant.physicalAddress,
    primaryPhone: location?.phone ?? tenant.contactPhone,
    receiptHeader: header ?? null,
    receiptFooter: footer ?? null,
    currency: tenant.currency,
  };
}

function buildExtraLines(serviceCharges: unknown, delivery: unknown): SharedLineItem[] {
  const charges = asArray<RawServiceCharge>(serviceCharges).map((charge) => ({
    name: charge.name,
    sku: null,
    quantity: 1,
    unitPriceCents: charge.feeCents,
    discountAmountCents: 0,
    taxAmountCents: charge.taxAmountCents ?? 0,
    lineTotalCents: charge.lineTotalCents ?? charge.feeCents,
    sectionLabel: null,
  }));
  const deliveryRow = delivery as RawDelivery;
  // A seller who absorbs the delivery cost themselves charges the customer nothing for it — skip
  // the line entirely rather than show "Delivery Fee: 0.00" (mirrors DESKTOP's own receipt.ts /
  // printer-service.ts change).
  const deliveryLine = deliveryRow && deliveryRow.feeCents > 0
    ? [
        {
          name: "Delivery Fee",
          sku: null,
          quantity: 1,
          unitPriceCents: deliveryRow.feeCents,
          discountAmountCents: 0,
          taxAmountCents: 0,
          lineTotalCents: deliveryRow.feeCents,
          sectionLabel: null,
        },
      ]
    : [];
  return [...charges, ...deliveryLine];
}

/** Fallbacks mirror DESKTOP's sync-engine.ts pull-apply fallbacks — a service charge synced from a
 * device that predates this feature carries no tax fields at all, and must be treated as "none"
 * (untaxed), not crash or silently misclassify as VAT. */
function asTaxableServiceCharges(serviceCharges: unknown): TaxableServiceCharge[] {
  return asArray<RawServiceCharge>(serviceCharges).map((charge) => ({
    feeCents: charge.feeCents,
    taxType: charge.taxType ?? "none",
    taxAmountCents: charge.taxAmountCents ?? 0,
    lineTotalCents: charge.lineTotalCents ?? charge.feeCents,
  }));
}

/** Exported for reuse by the Owner App's mobile-sales-service.ts — the owner viewing their own
 * tenant's own document is a plain authenticated read, not a public-token share, so it calls this
 * directly instead of minting a ShareLink. Same view-model either way — one source of truth. */
/** "Rice (kg)", 1.5 x KES 175 — a line printed in the unit it was sold in. */
function sharedLineUnits(name: string, item: RawItem): { name: string; quantity: number; unitPriceCents: number } {
  const line = displayLine(item);
  return { name: line.unitSuffix ? `${name} (${line.unitSuffix})` : name, quantity: line.quantity, unitPriceCents: line.unitPriceCents };
}

export async function buildSharedDocument(tenantId: string, entity: "sale" | "quotation", entityId: string): Promise<SharedDocumentResult | null> {
  const tenantRow = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { customProfiles: true, name: true, physicalAddress: true, contactPhone: true, currency: true, vatRatePercent: true, kraPin: true },
  });
  if (!tenantRow) return null;

  return withTenantContext(tenantId, async (tx) => {
    if (entity === "sale") {
      const sale = await tx.sale.findUnique({ where: { id: entityId } });
      if (!sale) return null;

      const items = asArray<RawItem>(sale.items);
      const [location, employee, customer, paymentMethod, products] = await Promise.all([
        tx.location.findUnique({ where: { id: sale.locationId } }),
        tx.employee.findUnique({ where: { id: sale.employeeId } }),
        sale.customerId ? tx.customer.findUnique({ where: { id: sale.customerId } }) : Promise.resolve(null),
        sale.paymentMethodId ? tx.paymentMethod.findUnique({ where: { id: sale.paymentMethodId } }) : Promise.resolve(null),
        tx.product.findMany({ where: { id: { in: items.map((i) => i.productId) } }, select: { id: true, name: true, sku: true } }),
      ]);
      const productById = new Map(products.map((p) => [p.id, p]));

      const isInvoice = sale.invoiceNumber !== null;
      const business = resolveBusinessInfo(location, tenantRow, isInvoice ? "invoice" : "receipt", sale.includeBusinessInfo);

      return redactDocumentStorefront(presentDocumentPrices({
        customProfiles: tenantRow.customProfiles,
        documentKind: isInvoice ? "invoice" : "receipt",
        ...business,
        documentNumber: isInvoice ? sale.invoiceNumber : sale.receiptNumber,
        dateLabel: (sale.completedAt ?? sale.localCreatedAt).toISOString(),
        employeeName: employee ? `${employee.firstName} ${employee.lastName}`.trim() : "—",
        branchName: sale.includeBusinessInfo ? (location?.locationName ?? "—") : "",
        // "Walk-in - Scott" when there's no real customer but a walk-in label was given at Checkout —
        // see DESKTOP's own walkInAwareCustomerName (sale-repository.ts) for the full reasoning.
        customerName: customer?.name ?? (sale.walkInName ? `Walk-in - ${sale.walkInName}` : null),
        businessKraPin: sale.includeBusinessInfo ? tenantRow.kraPin : null,
        customerKraPin: customer?.kraPin ?? null,
        includeBusinessInfo: sale.includeBusinessInfo,
        hasDeliveryNote: sale.delivery !== null,
        deliveryIsDelivered: (sale.delivery as RawDelivery)?.isDelivered ?? null,
        items: items.map((item) => ({
          ...sharedLineUnits(withVariant(productById.get(item.productId)?.name ?? "Unknown product", item.variantLabel), item),
          sku: productById.get(item.productId)?.sku ?? null,
          discountAmountCents: item.discountAmountCents,
          taxAmountCents: item.taxAmountCents,
          lineTotalCents: item.lineTotalCents,
          sectionLabel: item.sectionLabel ?? null,
        })),
        // A balance brought forward has no items: one line says what it is (balance-forward-service.ts).
        extraLines: sale.isBalanceForward
          ? [
              {
                name: sale.invoiceNotes || "Balance brought forward",
                sku: null,
                quantity: 1,
                unitPriceCents: sale.grandTotalCents,
                discountAmountCents: 0,
                taxAmountCents: 0,
                lineTotalCents: sale.grandTotalCents,
                sectionLabel: null,
              },
            ]
          : buildExtraLines(sale.serviceCharges, sale.delivery),
        subtotalCents: sale.subtotalCents,
        discountAmountCents: sale.discountAmountCents,
        taxAmountCents: sale.taxAmountCents,
        addedTaxCents: computeAddedTaxCents(withTaxableServiceCharges(items, asTaxableServiceCharges(sale.serviceCharges))),
        taxBreakdown: computeTaxBreakdown(withTaxableServiceCharges(items, asTaxableServiceCharges(sale.serviceCharges))),
        includeTaxBreakdown: sale.includeTaxBreakdown,
        vatRatePercent: tenantRow.vatRatePercent,
        grandTotalCents: sale.grandTotalCents,
        paymentMethodName: paymentMethod?.name ?? null,
        paymentReference: sale.paymentReference,
        amountReceivedCents: sale.amountReceivedCents,
        changeGivenCents: sale.changeGivenCents,
        payments: asArray<RawPayment>(sale.payments).map((payment) => ({
          receivedAt: payment.receivedAt,
          paymentMethodName: payment.paymentMethodName,
          reference: payment.reference,
          receivedByName: payment.receivedByName,
          amountCents: payment.amountCents,
        })),
        transactionType: sale.transactionType,
        notes: sale.invoiceNotes,
        notesSections: asArray<SharedNotesSection>(sale.notesSections),
        dueDate: isInvoice ? sale.dueDate : null,
        balanceDueCents: isInvoice ? sale.balanceDueCents : null,
        amountPaidCents: isInvoice ? sale.amountPaidCents : null,
        creditedCents: isInvoice ? await creditedValueForSale(tx, tenantId, sale.id) : null,
        paymentStatus: isInvoice
          ? computePaymentStatus({
              balanceDueCents: sale.balanceDueCents,
              amountPaidCents: sale.amountPaidCents,
              dueDate: sale.dueDate,
              cancelled: sale.paymentStatus === "cancelled",
            })
          : null,
        validUntil: null,
        quotationStatus: null,
      } satisfies SharedDocumentResult), tenantRow.customProfiles);
    }

    const quotation = await tx.quotation.findUnique({ where: { id: entityId } });
    if (!quotation) return null;

    const items = asArray<RawItem>(quotation.items);
    // Walk-in quotation — see the model's own doc comment. No customer row to look up at all.
    const customerId = quotation.customerId;
    const [location, employee, customer, products] = await Promise.all([
      tx.location.findUnique({ where: { id: quotation.locationId } }),
      tx.employee.findUnique({ where: { id: quotation.employeeId } }),
      customerId ? tx.customer.findUnique({ where: { id: customerId } }) : Promise.resolve(null),
      tx.product.findMany({ where: { id: { in: items.map((i) => i.productId) } }, select: { id: true, name: true, sku: true } }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));
    const business = resolveBusinessInfo(location, tenantRow, "quotation", quotation.includeBusinessInfo);

    return redactDocumentStorefront(presentDocumentPrices({
      customProfiles: tenantRow.customProfiles,
      documentKind: "quotation",
      ...business,
      documentNumber: quotation.quotationNumber,
      dateLabel: quotation.localCreatedAt.toISOString(),
      employeeName: employee ? `${employee.firstName} ${employee.lastName}`.trim() : "—",
      branchName: quotation.includeBusinessInfo ? (location?.locationName ?? "—") : "",
      customerName: customer?.name ?? null,
      businessKraPin: quotation.includeBusinessInfo ? tenantRow.kraPin : null,
      customerKraPin: customer?.kraPin ?? null,
      includeBusinessInfo: quotation.includeBusinessInfo,
      hasDeliveryNote: quotation.delivery !== null,
      deliveryIsDelivered: (quotation.delivery as RawDelivery)?.isDelivered ?? null,
      items: items.map((item) => ({
        ...sharedLineUnits(withVariant(productById.get(item.productId)?.name ?? "Unknown product", item.variantLabel), item),
        sku: productById.get(item.productId)?.sku ?? null,
        discountAmountCents: item.discountAmountCents,
        taxAmountCents: item.taxAmountCents,
        lineTotalCents: item.lineTotalCents,
        sectionLabel: item.sectionLabel ?? null,
      })),
      extraLines: buildExtraLines(quotation.serviceCharges, quotation.delivery),
      subtotalCents: quotation.subtotalCents,
      discountAmountCents: quotation.discountAmountCents,
      taxAmountCents: quotation.taxAmountCents,
      addedTaxCents: computeAddedTaxCents(withTaxableServiceCharges(items, asTaxableServiceCharges(quotation.serviceCharges))),
      taxBreakdown: computeTaxBreakdown(withTaxableServiceCharges(items, asTaxableServiceCharges(quotation.serviceCharges))),
      includeTaxBreakdown: quotation.includeTaxBreakdown,
      vatRatePercent: tenantRow.vatRatePercent,
      grandTotalCents: quotation.grandTotalCents,
      paymentMethodName: null,
      paymentReference: null,
      amountReceivedCents: null,
      changeGivenCents: null,
      payments: [],
      transactionType: null,
      notes: quotation.notes,
      notesSections: asArray<SharedNotesSection>(quotation.notesSections),
      dueDate: null,
      balanceDueCents: null,
      amountPaidCents: null,
      creditedCents: null,
      paymentStatus: null,
      validUntil: quotation.validUntil,
      quotationStatus: computeQuotationStatus({ storedStatus: quotation.status, validUntil: quotation.validUntil }),
    } satisfies SharedDocumentResult), tenantRow.customProfiles);
  });
}

/** entityId here is the PARENT sale/quotation's own id, not the delivery's — a delivery note has no
 * standalone Postgres table of its own (it travels inside Sale.delivery/Quotation.delivery as a JSON
 * blob, same as service charges), so there's nothing else to key a lookup by. riderId inside that
 * JSON is resolved against the real Rider table here (mirrors the Product-name lookup for items) —
 * DESKTOP's own push payload only embeds riderId, not the rider's name/phone/company. */
export async function buildSharedDeliveryNote(
  tenantId: string,
  parentEntity: "sale" | "quotation",
  parentId: string,
): Promise<SharedDeliveryNoteResult | null> {
  const tenantRow = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { customProfiles: true, name: true, physicalAddress: true, contactPhone: true, currency: true, vatRatePercent: true },
  });
  if (!tenantRow) return null;

  return withTenantContext(tenantId, async (tx) => {
    const parent =
      parentEntity === "sale"
        ? await tx.sale.findUnique({ where: { id: parentId } })
        : await tx.quotation.findUnique({ where: { id: parentId } });
    if (!parent) return null;

    const delivery = parent.delivery as RawDelivery;
    if (!delivery) return null;

    const isInvoice = parentEntity === "sale" && (parent as { invoiceNumber: string | null }).invoiceNumber !== null;
    const order = parentEntity === "sale" ? await tx.orderRequest.findFirst({ where: { saleId: parent.id }, select: { payload: true } }) : null;
    return composeDeliveryNote(tx, tenantRow, {
      delivery,
      items: asArray<RawItem>((parent as { items: unknown }).items),
      locationId: parent.locationId,
      customerId: (parent as { customerId: string | null }).customerId,
      plannedDeliveryDate: (order?.payload as { deliveryDate?: string } | null)?.deliveryDate ?? null,
      documentType: parentEntity === "quotation" ? "quotation" : isInvoice ? "invoice" : "receipt",
      sourceDocumentLabel: parentEntity === "quotation" ? "Quotation" : isInvoice ? "Invoice" : "Receipt",
      sourceDocumentNumber:
        parentEntity === "quotation"
          ? (parent as { quotationNumber: string }).quotationNumber
          : ((parent as { invoiceNumber: string | null }).invoiceNumber ?? (parent as { receiptNumber: string | null }).receiptNumber),
      dateLabel:
        parentEntity === "sale"
          ? ((parent as { completedAt: Date | null; localCreatedAt: Date }).completedAt ?? (parent as { localCreatedAt: Date }).localCreatedAt).toISOString()
          : (parent as { localCreatedAt: Date }).localCreatedAt.toISOString(),
    });
  });
}

type DeliveryTenantRow = { customProfiles: string[]; name: string; physicalAddress: string | null; contactPhone: string | null; currency: string; vatRatePercent: unknown };

/** The delivery note itself, from a delivery and the goods it carries: a real one (buildSharedDeliveryNote)
 * or the preview of a Customer Order Request still waiting for approval (previewOrderDeliveryNote). */
export async function composeDeliveryNote(
  tx: Prisma.TransactionClient,
  tenantRow: DeliveryTenantRow,
  source: {
    delivery: NonNullable<RawDelivery>;
    items: Array<Pick<RawItem, "productId" | "quantity" | "unitPriceCents" | "unitCode" | "unitFactor" | "variantLabel">>;
    locationId: string;
    customerId: string | null;
    plannedDeliveryDate: string | null;
    documentType: "quotation" | "invoice" | "receipt";
    sourceDocumentLabel: string;
    sourceDocumentNumber: string | null;
    dateLabel: string;
  },
): Promise<SharedDeliveryNoteResult> {
  {
    const { delivery } = source;
    const otherRiderIds = asArray<string>(delivery.otherRiderIds);
    const [location, rider, otherRiderRows] = await Promise.all([
      tx.location.findUnique({ where: { id: source.locationId } }),
      delivery.riderId ? tx.rider.findUnique({ where: { id: delivery.riderId } }) : Promise.resolve(null),
      otherRiderIds.length > 0
        ? tx.rider.findMany({
            where: { id: { in: otherRiderIds } },
            select: { id: true, name: true, phone: true, company: true, vehicleDescription: true },
          })
        : Promise.resolve([]),
    ]);
    // The goods: the parent document's own lines (a quotation's or an invoice's), no prices.
    const goodsItems = source.items;
    const goodsProducts = goodsItems.length
      ? await tx.product.findMany({ where: { id: { in: goodsItems.map((item) => item.productId) } }, select: { id: true, name: true } })
      : [];
    const goods: DeliveryGoodsLine[] = goodsItems.map((item) => {
      const product = goodsProducts.find((row) => row.id === item.productId);
      const shown = displayLine(item);
      return {
        name: withVariant(product?.name ?? "Unknown product", item.variantLabel),
        // No brand / category line any more (client 2026-12-10: shorter notes); the field stays for older apps.
        detail: null,
        quantity: `${shown.quantity}${shown.unitSuffix ? ` ${shown.unitSuffix}` : ""}`,
      };
    });
    const otherRiderDetails = otherRiderIds
      .map((riderId) => otherRiderRows.find((row) => row.id === riderId))
      .filter((row) => row !== undefined)
      .map((row) => ({ name: row.name, phone: row.phone ?? null, company: row.company ?? null, vehicleDescription: row.vehicleDescription ?? null }));
    // Delivery notes have no includeBusinessInfo toggle of their own — out of scope for this
    // feature (only receipts/invoices/quotations), always shows full business identity.
    const business = resolveBusinessInfo(location, tenantRow as Parameters<typeof resolveBusinessInfo>[1], source.documentType, true);

    const customerRow = source.customerId ? await tx.customer.findUnique({ where: { id: source.customerId }, select: { name: true } }) : null;
    const { plannedDeliveryDate, sourceDocumentLabel, sourceDocumentNumber, dateLabel } = source;

    return redactDocumentStorefront({
      documentKind: "delivery_note",
      businessName: business.businessName,
      physicalAddress: business.physicalAddress,
      primaryPhone: business.primaryPhone,
      deliveryNoteNumber: delivery.deliveryNoteNumber,
      sourceDocumentLabel,
      sourceDocumentNumber,
      dateLabel,
      recipientName: delivery.recipientName,
      country: delivery.country,
      town: delivery.town,
      deliveryAddress: delivery.physicalAddress,
      // Custom profile "paymentInfoNotes": staff paste payment confirmations into the delivery notes,
      // so a printed / shared delivery note never carries them (they stay on the order in the apps).
      deliveryNotes: hasProfileFeature(tenantRow.customProfiles, "paymentInfoNotes") ? null : delivery.notes,
      riderName: rider?.name ?? null,
      riderPhone: rider?.phone ?? null,
      riderCompany: rider?.company ?? null,
      riderVehicleDescription: rider?.vehicleDescription ?? null,
      goods,
      customerName: customerRow?.name ?? null,
      plannedDeliveryDate,
      logistics: delivery.logistics ?? null,
      otherRiderDetails,
      isDelivered: delivery.isDelivered,
      deliveredAt: delivery.deliveredAt,
    } satisfies SharedDeliveryNoteResult, tenantRow.customProfiles);
  }
}

/** customerId here (not a Sale/Quotation id) — a statement has no document row of its own, it's
 * recomputed live from whichever of the customer's invoices are still outstanding, same query
 * findCustomerOutstandingBalanceRow already runs locally for the credit-limit check, just returning
 * the invoice-by-invoice detail instead of only the sum. Exported for reuse by the Owner App's
 * mobile-customers-service.ts — same "authenticated owner, not a public token" reasoning as
 * buildSharedDocument's own export comment. */
export async function buildSharedStatement(tenantId: string, customerId: string): Promise<SharedStatementResult | null> {
  const tenantRow = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { customProfiles: true, name: true, physicalAddress: true, contactPhone: true, currency: true, vatRatePercent: true },
  });
  if (!tenantRow) return null;

  return withTenantContext(tenantId, async (tx) => {
    const customer = await tx.customer.findUnique({ where: { id: customerId } });
    if (!customer) return null;

    const outstandingInvoices = await tx.sale.findMany({
      where: { customerId, invoiceNumber: { not: null }, paymentStatus: { notIn: ["paid", "cancelled"] } },
      orderBy: { dueDate: "asc" },
    });

    const lines: SharedStatementInvoiceLine[] = outstandingInvoices.map((sale) => ({
      id: sale.id,
      invoiceNumber: sale.invoiceNumber,
      invoiceDate: sale.invoiceDate,
      dueDate: sale.dueDate,
      grandTotalCents: sale.grandTotalCents,
      amountPaidCents: sale.amountPaidCents,
      balanceDueCents: sale.balanceDueCents,
      paymentStatus: sale.paymentStatus,
    }));

    return redactDocumentStorefront({
      customProfiles: tenantRow.customProfiles,
      documentKind: "statement",
      businessName: tenantRow.name,
      physicalAddress: tenantRow.physicalAddress,
      primaryPhone: tenantRow.contactPhone,
      currency: tenantRow.currency,
      customerId: customer.id,
      customerName: customer.name,
      customerPhone: customer.phone,
      customerEmail: customer.email,
      creditLimitCents: customer.creditLimitCents,
      generatedAt: new Date().toISOString(),
      invoices: lines,
      totalInvoicedCents: lines.reduce((sum, line) => sum + line.grandTotalCents, 0),
      totalPaidCents: lines.reduce((sum, line) => sum + line.amountPaidCents, 0),
      totalOutstandingCents: lines.reduce((sum, line) => sum + line.balanceDueCents, 0),
    } satisfies SharedStatementResult, tenantRow.customProfiles);
  });
}

// ---------------------------------------------------------------------------------------------
// WhatsApp/email message formatting — built to mirror the on-screen/print receipt as closely as a
// text message can (same business header, same "qty x price = total" line shape, same dashed
// section rule), per direct user feedback that the first version looked nothing like the actual
// document. Emoji is deliberately minimal: one kind emoji up top, a package per line item, the clip
// on the download link, and the balance-due warning — nothing else, per explicit user feedback that
// a heavier emoji set "made it look like a joke". WhatsApp's own real (limited) markdown: *bold*,
// _italic_, ~strikethrough~. Plain unicode dashes render fine as visual section separators in both
// WhatsApp and any email client. Same message used for both channels (mailto: bodies are plain text
// too, so there's no reason to maintain two versions).
// ---------------------------------------------------------------------------------------------

const SEPARATOR = "┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄";

const KIND_EMOJI: Record<PricedDocumentKind, string> = { receipt: "🧾", invoice: "📄", quotation: "📋" };
const KIND_LABEL: Record<PricedDocumentKind, string> = { receipt: "Receipt", invoice: "Invoice", quotation: "Quotation" };
const DELIVERY_EMOJI = "🚚";
const STATEMENT_EMOJI = "📊";

/** Totals read 2 places; a unit price with more decimals (up to 4, e.g. KES 0.2213 a gram) shows them. */
export function formatMoney(cents: number, currency: string): string {
  return `${currency} ${(Math.round(cents * 100) / 10_000).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

/** `includePreview: false` is the "Include WhatsApp preview" checkbox unchecked — client told the
 * user the full formatted breakdown isn't always wanted, just a short "here's your document" line
 * plus the link. Kept dead simple: kind, number, date, link — same for every document kind. */
function buildCompactShareMessage(kindEmoji: string, kindLabel: string, documentNumber: string, dateLabel: string, url: string): string {
  return [`${kindEmoji} *${kindLabel.toUpperCase()}*`, documentNumber, dateLabel, "", `📎 View & download: ${url}`].join("\n");
}

function buildShareMessage(doc: SharedDocumentResult, url: string, includePreview: boolean): string {
  if (!includePreview) {
    return buildCompactShareMessage(
      KIND_EMOJI[doc.documentKind],
      KIND_LABEL[doc.documentKind],
      doc.documentNumber ?? "-",
      formatDocumentDate(doc.dateLabel),
      url,
    );
  }

  const lines: string[] = [];
  const money = (cents: number) => formatMoney(cents, doc.currency);

  lines.push(`${KIND_EMOJI[doc.documentKind]} *${KIND_LABEL[doc.documentKind].toUpperCase()}*`);
  lines.push("");
  if (doc.businessName) lines.push(`*${doc.businessName}*`);
  if (doc.physicalAddress) lines.push(doc.physicalAddress);
  if (doc.primaryPhone) lines.push(doc.primaryPhone);
  if (doc.receiptHeader) lines.push(`_${doc.receiptHeader}_`);

  lines.push(SEPARATOR);
  lines.push(`${KIND_LABEL[doc.documentKind]}: ${doc.documentNumber ?? "-"}`);
  lines.push(`Date: ${formatDocumentDateTime(doc.dateLabel)}`);
  if (doc.includeBusinessInfo) {
    lines.push(`Served by: ${doc.employeeName}${doc.branchName ? ` · Branch: ${doc.branchName}` : ""}`);
  }
  if (doc.customerName) lines.push(`Customer: ${doc.customerName}`);
  if (doc.dueDate) lines.push(`Due: ${formatDocumentDate(doc.dueDate)}`);
  if (doc.validUntil) lines.push(`Valid until: ${formatDocumentDate(doc.validUntil)}`);

  lines.push(SEPARATOR);
  // Client request: grouped by section (e.g. "Lighting", "Sound") the same way the printed
  // document is — see groupItemsBySections' own doc comment. extraLines (service charges/delivery)
  // are never sectioned, so they still print flat afterward, same as before this feature.
  const totalLineCount = doc.items.length + doc.extraLines.length;
  let printedCount = 0;
  const printItem = (item: SharedLineItem): void => {
    lines.push(`📦 ${item.name}`);
    lines.push(`${item.quantity} x ${money(item.unitPriceCents)} = *${money(item.lineTotalCents)}*`);
    if (item.discountAmountCents > 0) lines.push(`Discount: -${money(item.discountAmountCents)}`);
    printedCount += 1;
    if (printedCount < totalLineCount) lines.push("");
  };
  for (const group of groupItemsBySections(doc.items)) {
    if (group.label) lines.push(`*${group.label.toUpperCase()}*`);
    group.items.forEach(printItem);
    if (group.label) lines.push(`_${group.label} Subtotal: ${money(group.subtotalCents)}_`);
  }
  doc.extraLines.forEach(printItem);

  lines.push(SEPARATOR);
  lines.push(`Subtotal: ${money(doc.subtotalCents)}`);
  if (doc.discountAmountCents > 0) lines.push(`Discount: -${money(doc.discountAmountCents)}`);
  lines.push(`*TOTAL: ${money(doc.grandTotalCents)}*`);
  if (doc.creditedCents) lines.push(`Credit Notes: -${money(doc.creditedCents)}`);
  if (doc.balanceDueCents !== null && doc.balanceDueCents > 0) {
    lines.push(`⚠️ *Balance Due: ${money(doc.balanceDueCents)}*`);
  }

  // Same "Payments Made" content and Payments-before-Tax-Breakdown ordering as the printed/PDF
  // invoice (document-html.ts's buildInvoiceDocumentHtml) — an invoice's actual payment history,
  // distinct from the single-transaction paymentMethodName/paymentReference/amountReceivedCents
  // block below (which only ever applies to a receipt's one-shot payment, never an invoice's).
  if (doc.payments.length > 0) {
    lines.push(SEPARATOR);
    lines.push("*Payments Made*");
    for (const payment of doc.payments) {
      lines.push(
        `${formatDocumentDate(payment.receivedAt)} · ${payment.paymentMethodName}${payment.reference ? ` (${payment.reference})` : ""}: *${money(payment.amountCents)}*`,
      );
      lines.push(`  Received by ${payment.receivedByName}`);
    }
  }

  if (doc.taxBreakdown.length > 0) {
    lines.push(SEPARATOR);
    lines.push("*Tax Breakdown*");
    for (const entry of doc.taxBreakdown) {
      lines.push(`${taxBreakdownLabel(entry.taxType, doc.vatRatePercent)}: Net ${money(entry.netCents)} / Tax ${money(entry.taxCents)}`);
    }
  }

  if (doc.paymentMethodName || doc.paymentReference || doc.amountReceivedCents !== null) {
    lines.push(SEPARATOR);
    if (doc.paymentMethodName) lines.push(`Payment: ${doc.paymentMethodName}`);
    if (doc.paymentReference) lines.push(`Ref: ${doc.paymentReference}`);
    if (doc.amountReceivedCents !== null) lines.push(`Received: ${money(doc.amountReceivedCents)}`);
    if (doc.changeGivenCents !== null && doc.changeGivenCents > 0) lines.push(`Change: ${money(doc.changeGivenCents)}`);
  }

  lines.push(SEPARATOR);
  lines.push(doc.receiptFooter ?? "Thank you for your business!");
  lines.push("");
  lines.push(`📎 View & download: ${url}`);

  return lines.join("\n");
}

function buildDeliveryShareMessage(doc: SharedDeliveryNoteResult, url: string, includePreview: boolean): string {
  if (!includePreview) {
    return buildCompactShareMessage(DELIVERY_EMOJI, "Delivery Note", doc.deliveryNoteNumber, new Date(doc.dateLabel).toLocaleDateString(), url);
  }

  const lines: string[] = [];

  lines.push(`${DELIVERY_EMOJI} *DELIVERY NOTE*`);
  lines.push("");
  if (doc.businessName) lines.push(`*${doc.businessName}*`);
  if (doc.physicalAddress) lines.push(doc.physicalAddress);
  if (doc.primaryPhone) lines.push(doc.primaryPhone);

  lines.push(SEPARATOR);
  lines.push(`Delivery Note: ${doc.deliveryNoteNumber}`);
  lines.push(`${doc.sourceDocumentLabel}: ${doc.sourceDocumentNumber ?? "-"}`);
  lines.push(`Date: ${new Date(doc.dateLabel).toLocaleString()}`);
  lines.push(`Status: ${doc.isDelivered ? "Delivered" : "Pending"}`);

  lines.push(SEPARATOR);
  lines.push("*Deliver To*");
  lines.push(doc.recipientName);
  lines.push(doc.deliveryAddress);
  const townCountry = [doc.town, doc.country].filter(Boolean).join(", ");
  if (townCountry) lines.push(townCountry);
  if (doc.deliveryNotes) lines.push(`Notes: ${doc.deliveryNotes}`);

  if (doc.goods.length > 0) {
    lines.push(SEPARATOR);
    lines.push("*Goods*");
    for (const good of doc.goods) lines.push(`${good.quantity} x ${good.name}${good.detail ? ` (${good.detail})` : ""}`);
  }

  // Every rider in full, numbered when there's more than one.
  const riders = doc.riderName
    ? [{ name: doc.riderName, phone: doc.riderPhone, company: doc.riderCompany, vehicleDescription: doc.riderVehicleDescription }, ...doc.otherRiderDetails]
    : [];
  riders.forEach((rider, index) => {
    lines.push(SEPARATOR);
    lines.push(riders.length > 1 ? `*Rider ${index + 1}*` : "*Rider*");
    lines.push(rider.name);
    if (rider.phone) lines.push(rider.phone);
    if (rider.company) lines.push(rider.company);
    if (rider.vehicleDescription) lines.push(rider.vehicleDescription);
  });

  lines.push(SEPARATOR);
  lines.push("");
  lines.push(`📎 View & download: ${url}`);

  return lines.join("\n");
}

function buildStatementShareMessage(doc: SharedStatementResult, url: string, includePreview: boolean): string {
  if (!includePreview) {
    // Statements have no document number of their own — the customer's name stands in for it.
    return buildCompactShareMessage(STATEMENT_EMOJI, "Statement", doc.customerName, new Date(doc.generatedAt).toLocaleDateString(), url);
  }

  const lines: string[] = [];
  const money = (cents: number) => formatMoney(cents, doc.currency);

  lines.push(`${STATEMENT_EMOJI} *STATEMENT*`);
  lines.push("");
  if (doc.businessName) lines.push(`*${doc.businessName}*`);
  if (doc.physicalAddress) lines.push(doc.physicalAddress);
  if (doc.primaryPhone) lines.push(doc.primaryPhone);

  lines.push(SEPARATOR);
  lines.push(`Statement For: ${doc.customerName}`);
  lines.push(`Date: ${new Date(doc.generatedAt).toLocaleDateString()}`);
  if (doc.creditLimitCents !== null) {
    const availableCents = Math.max(0, doc.creditLimitCents - doc.totalOutstandingCents);
    lines.push(`Credit Limit: ${money(doc.creditLimitCents)} (Available: ${money(availableCents)})`);
  }

  lines.push(SEPARATOR);
  if (doc.invoices.length === 0) {
    lines.push("No outstanding invoices.");
  } else {
    doc.invoices.forEach((invoice, index) => {
      const due = invoice.dueDate ? new Date(invoice.dueDate).toLocaleDateString() : "-";
      lines.push(`${invoice.invoiceNumber ?? "-"} — Due ${due}`);
      lines.push(`Invoice Value: ${money(invoice.grandTotalCents)}`);
      lines.push(`Paid: ${money(invoice.amountPaidCents)}`);
      lines.push(`Balance: *${money(invoice.balanceDueCents)}*`);
      if (index < doc.invoices.length - 1) lines.push("");
    });
  }

  lines.push(SEPARATOR);
  lines.push(`Total Invoiced: ${money(doc.totalInvoicedCents)}`);
  lines.push(`Total Paid: ${money(doc.totalPaidCents)}`);
  lines.push(`*TOTAL OUTSTANDING: ${money(doc.totalOutstandingCents)}*`);
  lines.push("");
  lines.push(`📎 View & download: ${url}`);

  return lines.join("\n");
}
