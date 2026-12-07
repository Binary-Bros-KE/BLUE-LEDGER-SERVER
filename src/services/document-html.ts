import { skylightPaymentDeadline } from "../lib/skylight-payment-deadline.js";
import { presentDocumentPrices } from "../lib/document-prices.js";
import { redactDocumentStorefront } from "../lib/document-privacy.js";
import { hasProfileFeature, invoiceNotesLabel, relabeler } from "../lib/custom-profiles.js";
import { formatDocumentDate, formatDocumentDateTime } from "../lib/document-date.js";
import { groupItemsBySections } from "../lib/document-sections.js";
import { taxBreakdownLabel, type TaxBreakdownEntry } from "../lib/tax-breakdown.js";
import { formatMoney } from "./share-service.js";
import type {
  SharedCreditNoteResult,
  SharedDeliveryNoteResult,
  SharedDocumentResult,
  SharedLineItem,
  SharedResult,
  SharedStatementResult,
} from "./share-service.js";

// ---------------------------------------------------------------------------------------------
// Ported, line-for-line where possible, from DESKTOP's src/main/services/printer-service.ts
// (buildReceiptHtml/buildInvoiceHtml/buildQuotationHtml/buildDeliveryNoteHtml) — the exact same
// templates DESKTOP renders to PDF via Electron's webContents.printToPDF(). The public share page
// renders THIS SAME HTML (via an iframe, see routes/share.ts's "/print" endpoint and SHARE's own
// /api/print proxy) instead of an independently-styled React component, specifically because two
// separate hand-rolled templates for the same document drifted apart and looked like they came from
// different software — see the user's own reaction to that. One deviation, unavoidable: no business
// logo — logo files live only on the device's local filesystem and were never synced to the cloud
// (a real, pre-existing gap, not something this endpoint can paper over without a whole
// image-sync feature). Every other visual detail — fonts, colors, spacing, table columns — matches.
// ---------------------------------------------------------------------------------------------

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Ported from DESKTOP's printer-service.ts (buildTaxBreakdownHtml) — the tax breakdown every
 * document renders below its main totals, never contributing to the total itself. */
function buildTaxBreakdownHtml(
  breakdown: TaxBreakdownEntry[],
  vatRatePercent: number,
  money: (cents: number) => string,
): string {
  if (breakdown.length === 0) return "";
  const rows = breakdown
    .map(
      (entry) => `
      <tr>
        <td>${escapeHtml(taxBreakdownLabel(entry.taxType, vatRatePercent, entry.pricingMode))}</td>
        <td class="right">${money(entry.netCents)}</td>
        <td class="right">${money(entry.taxCents)}</td>
        <td class="right">${money(entry.grossCents)}</td>
      </tr>`,
    )
    .join("");
  return `
    <p class="tax-breakdown-title">Tax Breakdown</p>
    <table class="tax-breakdown">
      <thead>
        <tr><th>Category</th><th class="right">Net</th><th class="right">Tax</th><th class="right">Gross</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

/** Shared by buildReceiptDocumentHtml/buildInvoiceDocumentHtml/buildQuotationDocumentHtml — mirrors
 * DESKTOP's own LETTERHEAD_STYLES constant (printer-service.ts) byte-for-byte; kept in sync by hand,
 * no code sharing is possible across the Electron-main/Express runtime boundary. See that constant's
 * own doc comment for why `.items-frame`'s min-height/spacer/margin-top:auto combination exists (the
 * field-reported "the bordered box should fill the page even with one item" request) and why it's
 * 500px, not the originally-tuned 640px (that overflowed onto a 2nd page once "Payments Made" + "Tax
 * Breakdown" — both rendered below this frame — pushed total page height past A4 on a real invoice;
 * 500px was verified against that same real scenario — 7 items + both extra tables — and fits one
 * page with a comfortable margin).
 * `.bill-to`/`.doc-vat`/`.payment-terms`/`table.meta-table` are the same extraction-from-`.meta` DESKTOP's
 * comment describes.
 *
 * `.items-frame`'s flex/min-height treatment is applied CONDITIONALLY via a `.fill-page` modifier
 * class — see DESKTOP's own doc comment for the full story: Electron's printToPDF cannot reliably
 * fragment a flex container across more than one physical page (it silently drops content beyond
 * where it gives up), so a document whose item table genuinely needs 2+ pages must stay a plain
 * block/border, not flex. pdf-service.ts's renderHtmlToPdf toggles the class the same way
 * renderHtmlToPdfBuffer does on DESKTOP (measure the frame's natural height, add `.fill-page` only if
 * it's already under 500px) — this SERVER path renders via Puppeteer's own CDP printToPDF, which
 * fragments flex containers correctly even unconditionally (verified), but the toggle is applied here
 * too anyway so both copies of this template stay behaviorally identical, not just visually. */
const LETTERHEAD_STYLES = `
  * { box-sizing: border-box; }
  /* Every border in this file is the same 1.5px/#4b5563 — see DESKTOP's own copy for why: a thinner
     hairline risked landing on a fractional pixel once rasterized, visibly thinning out (confirmed
     live on a table's own outer right edge) at some zoom levels while other edges stayed crisp — a
     real anti-aliasing artifact of sub-pixel border position, so it'd show up printed too. */
  /* No body padding — see DESKTOP's own copy for why: edge whitespace now comes entirely from
     renderHtmlToPdf's real print margins (all four sides), not CSS padding, since CSS padding on a
     box that fragments across a physical page break isn't guaranteed to keep providing left/right
     whitespace on continuation pages. */
  body { font-family: Arial, Helvetica, sans-serif; color: #1c1710; margin: 0; padding: 0; font-size: 12px; }
  /* max-width was 720px — see DESKTOP's own copy for why 700px: at 720px there was zero slack
     against the ~717px actually available once the 0.4in print margins are subtracted, so the
     rightmost border landed right at (very slightly past) the page's own edge and got clipped. */
  .sheet { max-width: 700px; margin: 0 auto; }
  .header { border-bottom: 1.5px solid #4b5563; }
  .header-row { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 14px; }
  .logo { display: block; height: auto; max-height: 60px; width: auto; max-width: 200px; object-fit: contain; margin-bottom: 6px; }
  .business-name { font-size: 19px; font-weight: bold; color: #1c1710; margin: 0; }
  .muted { color: #555; font-size: 11px; }
  .invoice-title, .doc-title { font-size: 27px; font-weight: bold; text-align: right; color: #1c1710; margin: 0; letter-spacing: 1.5px; }
  .badge { display: inline-block; margin-top: 6px; padding: 3px 10px; border-radius: 999px; font-size: 10px; font-weight: bold; text-transform: uppercase; background: #f1ede1; color: #1c1710; }

  /* Sits inside .header, below .header-row but ABOVE the header's own border-bottom rule — see
     DESKTOP's own copy for why margin-bottom is small (3px) rather than matching the 14px gap above. */
  .doc-vat { margin: 10px 0 3px; font-size: 10px; font-style: italic; color: #555; }
  .bill-to { margin-top: 12px; }
  .bill-to .label { font-size: 9px; text-transform: uppercase; color: #83795f; font-weight: bold; }
  .bill-to .name { font-size: 13px; font-weight: bold; margin: 2px 0 0; }

  table.meta-table { width: 100%; border-collapse: collapse; margin-top: 8px; border: 1.5px solid #4b5563; }
  table.meta-table th { background: #f0f0f0; color: #1c1710; text-transform: uppercase; font-size: 9px; font-weight: bold; padding: 6px 8px; text-align: left; border-bottom: 1.5px solid #4b5563; }
  table.meta-table th + th, table.meta-table td + td { border-left: 1.5px solid #4b5563; }
  table.meta-table td { padding: 6px 8px; font-size: 11px; font-weight: 600; }
  .payment-terms { margin-top: 8px; font-size: 10.5px; font-style: italic; color: #555; }

  /* box-decoration-break: clone — see DESKTOP's own copy for why: without it, a bordered box that
     fragments across a page break only shows its border at the very start/end of the whole box, not
     on each individual page fragment, making it look cut open instead of continuing cleanly. */
  .items-frame { border: 1.5px solid #4b5563; margin-top: 12px; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
  .items-frame.fill-page { display: flex; flex-direction: column; min-height: 500px; }
  table.items-table { width: 100%; border-collapse: collapse; }
  table.items-table th { text-align: left; font-size: 10px; text-transform: uppercase; font-weight: bold; padding: 7px 8px; border-bottom: 1.5px solid #4b5563; background: #f0f0f0; }
  table.items-table th + th, table.items-table td + td { border-left: 1.5px solid #4b5563; }
  table.items-table td { padding: 7px 8px; vertical-align: top; font-size: 11px; border-bottom: 1.5px solid #4b5563; }
  /* Client request: named item sections — see buildItemAndExtraRows' own doc comment. Mirrors
     DESKTOP's printer-service.ts identically. */
  table.items-table td.section-header { text-transform: uppercase; font-size: 10px; font-weight: bold; background: #f0f0f0; }
  table.items-table tr.section-subtotal td { font-weight: bold; background: #f8f7f4; }
  .items-spacer { flex: 1 1 auto; }
  .center { text-align: center; }
  .right { text-align: right; white-space: nowrap; }

  table.totals-table { width: 100%; border-collapse: collapse; margin-top: auto; border-top: 1.5px solid #4b5563; }
  table.totals-table td { padding: 5px 8px; font-size: 11px; }
  table.totals-table td:first-child { text-align: left; font-weight: bold; width: 70%; }
  table.totals-table td:last-child { text-align: right; }
  table.totals-table tr.grand td { font-weight: bold; font-size: 13px; border-top: 1.5px solid #4b5563; }
  table.totals-table tr.balance td { font-weight: bold; font-size: 13px; color: #ad3a29; }

  .tax-breakdown-title { margin-top: 16px; font-size: 10px; text-transform: uppercase; color: #83795f; font-weight: bold; }
  table.tax-breakdown { width: 100%; border-collapse: collapse; margin-top: 6px; border: 1.5px solid #4b5563; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
  table.tax-breakdown th { font-size: 10px; text-transform: uppercase; font-weight: bold; padding: 6px 8px; border-bottom: 1.5px solid #4b5563; background: #f0f0f0; text-align: left; }
  table.tax-breakdown th + th, table.tax-breakdown td + td { border-left: 1.5px solid #4b5563; }
  table.tax-breakdown td { padding: 5px 8px; font-size: 11px; }

  .payment { margin-top: 16px; }
  .payment p { margin: 2px 0; }
  .notes { margin-top: 16px; padding: 10px 12px; background: #f1ede1; border-radius: 4px; }
  .terms { margin-top: 14px; font-size: 11px; color: #666; }
  .signatures { display: flex; gap: 40px; margin-top: 48px; }
  .signature { flex: 1; }
  .signature .line { border-top: 1.5px solid #4b5563; margin-top: 40px; padding-top: 4px; font-size: 11px; color: #83795f; }
  .footer { margin-top: 20px; text-align: center; color: #83795f; font-size: 11px; }
  .item-cell { display: flex; align-items: center; gap: 8px; }
  .item-thumb { width: 96px; height: 96px; object-fit: contain; border-radius: 4px; flex: none; background: #f1ede1; }
`;

function formatDate(value: string | null): string {
  return formatDocumentDate(value);
}

function formatDateTime(value: string): string {
  return formatDocumentDateTime(value);
}

/** Mirrors DESKTOP's printer-service.ts daysBetween — whole days between two ISO dates, rounded,
 * used for the computed "Payment Terms: Payment due within N days" / "Quotation expires within N
 * days" line. Null (skip the line) if either date is missing. */
function daysBetween(startIso: string | null, endIso: string | null): number | null {
  if (!startIso || !endIso) return null;
  const diffMs = new Date(endIso).getTime() - new Date(startIso).getTime();
  if (!Number.isFinite(diffMs)) return null;
  // Clamped at 0 — see DESKTOP's own printer-service.ts daysBetween for why (same-day due dates can
  // round to -1 from time-of-day noise alone).
  return Math.max(0, Math.round(diffMs / (1000 * 60 * 60 * 24)));
}

const PAYMENT_STATUS_LABEL: Record<string, string> = {
  unpaid: "Unpaid",
  partially_paid: "Partially Paid",
  paid: "Paid",
  overdue: "Overdue",
  cancelled: "Cancelled",
};

const QUOTATION_STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  sent: "Sent",
  accepted: "Accepted",
  rejected: "Rejected",
  expired: "Expired",
  converted: "Converted",
};

/** Used for BOTH the HTML <title> (so a browser's own "Save as PDF" dialog suggests a sensible
 * filename instead of the URL) and the real download endpoint's Content-Disposition filename — one
 * function, so the two can never suggest different names for the same document. */
/** The file (and print title) name. With custom profiles (lib/custom-profiles.ts) the fixed word is
 * the business's own ("Customer-Order-Request-INV-…"); the document number is never changed. */
export function documentFilenameBase(doc: SharedResult & { customProfiles?: string[] }): string {
  const sanitize = (value: string) => value.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "");
  const word = relabeler(doc.customProfiles);
  switch (doc.documentKind) {
    case "receipt":
      return `Receipt-${sanitize(doc.documentNumber ?? "receipt")}`;
    case "invoice":
      return `${sanitize(word("Invoice"))}-${sanitize(doc.documentNumber ?? "invoice")}`;
    case "quotation":
      return `Quotation-${sanitize(doc.documentNumber ?? "quotation")}`;
    case "delivery_note":
      return `Delivery-Note-${sanitize(doc.deliveryNoteNumber)}`;
    case "statement":
      return `Statement-${sanitize(doc.customerName)}`;
    case "credit_note":
      return `Credit-Note-${sanitize(doc.creditNoteNumber)}`;
  }
}

function paymentDeadlineBadge(profiles: string[] | undefined, status: string, dueDate: string | null, balance: number | null): string {
  const deadline = skylightPaymentDeadline(profiles, status, dueDate, balance);
  const style = deadline ? ` style="background:transparent;border:1px dashed ${deadline.overdue ? "#7f1d1d" : "#2d5be3"};color:${deadline.overdue ? "#7f1d1d" : "#2d5be3"};print-color-adjust:exact;-webkit-print-color-adjust:exact;"` : "";
  return `<span class="badge"${style}>${escapeHtml(deadline?.label ?? PAYMENT_STATUS_LABEL[status] ?? status ?? "-")}</span>`;
}

export function buildDocumentHtml(doc: SharedResult): string {
  doc = redactDocumentStorefront(doc, (doc as {customProfiles?: string[]}).customProfiles);
  switch (doc.documentKind) {
    case "receipt":
      return buildReceiptDocumentHtml(presentDocumentPrices(doc));
    case "invoice":
      return buildInvoiceDocumentHtml(presentDocumentPrices(doc));
    case "quotation":
      return buildQuotationDocumentHtml(presentDocumentPrices(doc));
    case "delivery_note":
      return buildDeliveryNoteDocumentHtml(doc);
    case "statement":
      return buildStatementDocumentHtml(doc);
    case "credit_note":
      return buildCreditNoteDocumentHtml(doc);
  }
}

/** Same letterhead family as the invoice: what was credited, against which document, and how the
 * money was settled. */
function buildCreditNoteDocumentHtml(doc: SharedCreditNoteResult): string {
  const money = (cents: number): string => formatMoney(cents, doc.currency);
  const rows = doc.items
    .map(
      (item, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${escapeHtml(item.name)}</td>
        <td class="center">${item.quantity}</td>
        <td class="right">${money(item.unitPriceCents)}</td>
        <td class="right">${money(item.lineTotalCents)}</td>
      </tr>`,
    )
    .join("");
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>${escapeHtml(documentFilenameBase(doc))}</title>
<style>${LETTERHEAD_STYLES}</style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      <div class="header-row">
        <div>
          ${doc.businessName ? `<p class="business-name">${escapeHtml(doc.businessName)}</p>` : ""}
          ${doc.physicalAddress ? `<p class="muted">${escapeHtml(doc.physicalAddress)}</p>` : ""}
          ${doc.primaryPhone ? `<p class="muted">${escapeHtml(doc.primaryPhone)}</p>` : ""}
        </div>
        <div>
          <p class="invoice-title">CREDIT NOTE</p>
          <p class="muted" style="text-align:right;">${escapeHtml(doc.creditNoteNumber)}</p>
        </div>
      </div>
    </div>

    <div class="bill-to">
      <p class="label">Credited To</p>
      <p class="name">${escapeHtml(doc.customerName ?? "Walk-in Customer")}</p>
    </div>

    <table class="meta-table">
      <thead>
        <tr><th>Date</th><th>Against ${doc.againstKind === "invoice" ? "Invoice" : "Receipt"}</th><th>Approved By</th></tr>
      </thead>
      <tbody>
        <tr><td>${formatDate(doc.issuedAt)}</td><td>${escapeHtml(doc.againstNumber ?? "-")}</td><td>${escapeHtml(doc.approvedByName ?? "-")}</td></tr>
      </tbody>
    </table>

    <div class="items-frame">
      <table class="items-table">
        <thead>
          <tr><th>#</th><th>Product</th><th class="center">Qty</th><th class="right">Unit Price</th><th class="right">Line Total</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="items-spacer"></div>
      <table class="totals-table">
        <tr class="grand"><td>Total Credited</td><td>${money(doc.totalCents)}</td></tr>
        ${doc.againstKind === "invoice" ? `<tr><td>Taken Off Amount Owed</td><td>${money(doc.balanceReductionCents)}</td></tr>` : ""}
        <tr><td>Refunded</td><td>${money(doc.refundCents)}</td></tr>
        ${doc.invoiceBalanceCents !== null ? `<tr class="balance"><td>Invoice Balance Now</td><td>${money(doc.invoiceBalanceCents)}</td></tr>` : ""}
      </table>
    </div>

    <div class="notes"><strong>Reason</strong><p>${escapeHtml(doc.reason)}</p></div>
    <div class="footer">Thank you for your business!</div>
  </div>
</body>
</html>`;
}

/** Letterhead-style receipt — same visual family as the invoice/quotation/statement documents, NOT
 * the narrow Courier-New thermal-roll look. That narrow style still exists (DESKTOP's own
 * printer-service.ts keeps it, `compact: true`) for actually printing to an 80mm thermal printer —
 * but a receipt someone downloads or gets sent a link to should look like a real document, not
 * something meant for a till roll. Deliberately a simpler 5-column item table (no per-item
 * discount/tax/SKU columns) — a receipt's own view model (DESKTOP's ReceiptViewModel) never carried
 * that detail, so this matches what DESKTOP itself is able to show, not an invoice's fuller table. */
function buildReceiptDocumentHtml(doc: SharedDocumentResult): string {
  const money = (cents: number | null): string => (cents === null ? "-" : formatMoney(cents, doc.currency));

  const itemRows = [...doc.items, ...doc.extraLines]
    .map(
      (item, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${escapeHtml(item.name)}${item.discountAmountCents ? `<div class="muted">Discount: -${money(item.discountAmountCents)}</div>` : ""}</td>
        <td class="center">${item.quantity}</td>
        <td class="right">${money(item.unitPriceCents)}</td>
        <td class="right">${money(item.lineTotalCents)}</td>
      </tr>`,
    )
    .join("");

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>${escapeHtml(documentFilenameBase(doc))}</title>
<style>${LETTERHEAD_STYLES}</style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      <div class="header-row">
        <div>
          ${doc.businessName ? `<p class="business-name">${escapeHtml(doc.businessName)}</p>` : ""}
          ${doc.physicalAddress ? `<p class="muted">${escapeHtml(doc.physicalAddress)}</p>` : ""}
          ${doc.primaryPhone ? `<p class="muted">${escapeHtml(doc.primaryPhone)}</p>` : ""}
          ${doc.receiptHeader ? `<p class="muted">${escapeHtml(doc.receiptHeader)}</p>` : ""}
        </div>
        <div>
          <p class="invoice-title">RECEIPT</p>
          <p class="muted" style="text-align:right;">${escapeHtml(doc.documentNumber ?? "-")}</p>
        </div>
      </div>
    </div>

    <div class="bill-to">
      <p class="label">Sold To</p>
      <p class="name">${escapeHtml(doc.customerName ?? "Walk-in Customer")}</p>
    </div>

    <table class="meta-table">
      <thead>
        <tr><th>Date</th>${doc.includeBusinessInfo ? `<th>Served By</th>` : ""}</tr>
      </thead>
      <tbody>
        <tr><td>${formatDateTime(doc.dateLabel)}</td>${doc.includeBusinessInfo ? `<td>${escapeHtml(doc.employeeName)}</td>` : ""}</tr>
      </tbody>
    </table>

    <div class="items-frame">
      <table class="items-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Product</th>
            <th class="center">Qty</th>
            <th class="right">Unit Price</th>
            <th class="right">Line Total</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>
      <div class="items-spacer"></div>
      <table class="totals-table">
        <tr><td>Subtotal</td><td>${money(doc.subtotalCents)}</td></tr>
        ${doc.discountAmountCents > 0 ? `<tr><td>Discount</td><td>-${money(doc.discountAmountCents)}</td></tr>` : ""}
        ${doc.includeTaxBreakdown && doc.addedTaxCents > 0 ? `<tr><td>Total Tax</td><td>${money(doc.addedTaxCents)}</td></tr>` : ""}
        <tr class="grand"><td>Total</td><td>${money(doc.grandTotalCents)}</td></tr>
      </table>
    </div>

    ${doc.includeTaxBreakdown ? buildTaxBreakdownHtml(doc.taxBreakdown, doc.vatRatePercent, (cents) => money(cents)) : ""}

    <div class="payment">
      <p class="label" style="font-size:10px;text-transform:uppercase;color:#83795f;font-weight:bold;">Payment</p>
      <p>${escapeHtml(doc.paymentMethodName ?? "-")}</p>
      ${doc.paymentReference ? `<p>Ref: ${escapeHtml(doc.paymentReference)}</p>` : ""}
      ${doc.amountReceivedCents !== null ? `<p>Received: ${money(doc.amountReceivedCents)}</p>` : ""}
      ${doc.changeGivenCents !== null && doc.changeGivenCents > 0 ? `<p>Change: ${money(doc.changeGivenCents)}</p>` : ""}
    </div>

    <div class="footer">${escapeHtml(doc.receiptFooter ?? "Thank you for your business!")}</div>
  </div>
</body>
</html>`;
}

/** Renders items, then extra-charge rows (service charges + delivery fee) with a dashed discount
 * column — mirrors DESKTOP's buildExtraChargeRows exactly (those aren't real product lines, so
 * their Discount column is always "-", never a real 0). Tax is deliberately NOT a per-item column
 * here — see buildTaxBreakdownHtml, the one place tax is actually shown, below the totals. */
/** Client request: groups real product lines by sectionLabel (e.g. "Lighting", "Sound") — a header
 * row spanning every column before each named group, that group's own rows (numbered continuously
 * across the whole table, extraLines included), then a right-aligned subtotal row. The (label:
 * null) group — every item with no section, which is ALL of them on a document that never uses
 * this feature — renders with neither header nor subtotal, so the common case is byte-identical to
 * before this feature. Ported from DESKTOP's printer-service.ts buildGroupedItemRows, merged with
 * its own buildExtraChargeRows since this function already combines both concerns. extraLines
 * (service charges/delivery) are never sectioned, so they always print flat afterward. */
function buildItemAndExtraRows(items: SharedLineItem[], extraLines: SharedLineItem[], money: (cents: number | null) => string): string {
  const rows: string[] = [];
  let index = 0;
  for (const group of groupItemsBySections(items)) {
    if (group.label) {
      rows.push(`<tr><td colspan="6" class="section-header">${escapeHtml(group.label)}</td></tr>`);
    }
    for (const item of group.items) {
      index += 1;
      rows.push(`
      <tr>
        <td>${index}</td>
        <td>${escapeHtml(item.name)}${item.sku ? `<div class="muted">${escapeHtml(item.sku)}</div>` : ""}</td>
        <td class="center">${item.quantity}</td>
        <td class="right">${money(item.unitPriceCents)}</td>
        <td class="right">${item.discountAmountCents > 0 ? `-${money(item.discountAmountCents)}` : "-"}</td>
        <td class="right">${money(item.lineTotalCents)}</td>
      </tr>`);
    }
    if (group.label) {
      rows.push(`
      <tr class="section-subtotal">
        <td colspan="5" class="right">${escapeHtml(group.label)} Subtotal</td>
        <td class="right">${money(group.subtotalCents)}</td>
      </tr>`);
    }
  }

  for (const line of extraLines) {
    index += 1;
    rows.push(`
      <tr>
        <td>${index}</td>
        <td>${escapeHtml(line.name)}</td>
        <td class="center">1</td>
        <td class="right">${money(line.unitPriceCents)}</td>
        <td class="right">-</td>
        <td class="right">${money(line.lineTotalCents)}</td>
      </tr>`);
  }

  return rows.join("");
}

function buildInvoiceDocumentHtml(doc: SharedDocumentResult): string {
  const money = (cents: number | null): string => (cents === null ? "-" : formatMoney(cents, doc.currency));
  const itemRows = buildItemAndExtraRows(doc.items, doc.extraLines, money);

  const paymentRows = doc.payments
    .map(
      (payment) => `
      <tr>
        <td>${escapeHtml(formatDateTime(payment.receivedAt))}</td>
        <td>${escapeHtml(payment.paymentMethodName)}</td>
        <td>${escapeHtml(payment.reference ?? "-")}</td>
        <td>${escapeHtml(payment.receivedByName)}</td>
        <td class="right">${money(payment.amountCents)}</td>
      </tr>`,
    )
    .join("");

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>${escapeHtml(documentFilenameBase(doc))}</title>
<style>${LETTERHEAD_STYLES}</style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      <div class="header-row">
        <div>
          ${doc.businessName ? `<p class="business-name">${escapeHtml(doc.businessName)}</p>` : ""}
          ${doc.physicalAddress ? `<p class="muted">${escapeHtml(doc.physicalAddress)}</p>` : ""}
          ${doc.primaryPhone ? `<p class="muted">${escapeHtml(doc.primaryPhone)}</p>` : ""}
        </div>
        <div>
          <p class="invoice-title" data-no-relabel>INVOICE</p>
          <p class="muted" style="text-align:right;">${escapeHtml(doc.documentNumber ?? "-")}</p>
          <div style="text-align:right;">${paymentDeadlineBadge(doc.customProfiles, doc.paymentStatus ?? "", doc.dueDate, doc.balanceDueCents)}</div>
        </div>
      </div>
      ${doc.businessKraPin ? `<p class="doc-vat">Our VAT No. ${escapeHtml(doc.businessKraPin)}</p>` : ""}
    </div>

    <div class="bill-to">
      <p class="label">Billed To:</p>
      <p class="name">${escapeHtml(doc.customerName ?? "Walk-in Customer")}</p>
    </div>

    <table class="meta-table">
      <thead>
        <tr><th>Invoice Date</th><th>Due Date</th>${doc.includeBusinessInfo ? `<th>Issued By</th>` : ""}<th>Your VAT No.</th></tr>
      </thead>
      <tbody>
        <tr>
          <td>${formatDate(doc.dateLabel)}</td>
          <td>${formatDate(doc.dueDate)}</td>
          ${doc.includeBusinessInfo ? `<td>${escapeHtml(doc.employeeName)}</td>` : ""}
          <td>${escapeHtml(doc.customerKraPin ?? "-")}</td>
        </tr>
      </tbody>
    </table>

    ${
      (() => {
        const days = daysBetween(doc.dateLabel, doc.dueDate);
        return days === null ? "" : `<p class="payment-terms">Payment Terms: Payment due within ${days} day${days === 1 ? "" : "s"}</p>`;
      })()
    }

    <div class="items-frame">
      <table class="items-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Product</th>
            <th class="center">Qty</th>
            <th class="right">Unit Price</th>
            <th class="right">Discount</th>
            <th class="right">Line Total</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>
      <div class="items-spacer"></div>
      <table class="totals-table">
        <tr><td>Subtotal</td><td>${money(doc.subtotalCents)}</td></tr>
        ${doc.discountAmountCents > 0 ? `<tr><td>Discount</td><td>-${money(doc.discountAmountCents)}</td></tr>` : ""}
        ${doc.includeTaxBreakdown && doc.addedTaxCents > 0 ? `<tr><td>Total Tax</td><td>${money(doc.addedTaxCents)}</td></tr>` : ""}
        <tr class="grand"><td>Total</td><td>${money(doc.grandTotalCents)}</td></tr>
        ${doc.creditedCents ? `<tr><td>Credit Notes</td><td>-${money(doc.creditedCents)}</td></tr>` : ""}
        <tr><td>Amount Paid</td><td>${money(doc.amountPaidCents ?? (doc.grandTotalCents !== null && doc.balanceDueCents !== null ? doc.grandTotalCents - doc.balanceDueCents - (doc.creditedCents ?? 0) : null))}</td></tr>
        <tr class="balance"><td>Balance Due</td><td>${money(doc.balanceDueCents)}</td></tr>
      </table>
    </div>

    ${
      doc.payments.length > 0
        ? `<p class="tax-breakdown-title">Payments Made</p>
    <table class="tax-breakdown">
      <thead>
        <tr><th>Date</th><th>Method</th><th>Reference</th><th>Received By</th><th class="right">Amount</th></tr>
      </thead>
      <tbody>${paymentRows}</tbody>
    </table>`
        : ""
    }

    ${doc.includeTaxBreakdown ? buildTaxBreakdownHtml(doc.taxBreakdown, doc.vatRatePercent, (cents) => money(cents)) : ""}

    ${doc.notes ? `<div class="notes"><strong>${escapeHtml(invoiceNotesLabel(doc.customProfiles))}</strong><p>${escapeHtml(doc.notes)}</p></div>` : ""}

    ${doc.notesSections.map((section) => `<div class="notes"><strong>${escapeHtml(section.title)}</strong><p>${escapeHtml(section.body)}</p></div>`).join("")}

    <div class="footer">${escapeHtml(doc.receiptFooter ?? "Thank you for your business!")}</div>
  </div>
</body>
</html>`;
}

function buildQuotationDocumentHtml(doc: SharedDocumentResult): string {
  const money = (cents: number | null): string => (cents === null ? "-" : formatMoney(cents, doc.currency));
  const itemRows = buildItemAndExtraRows(doc.items, doc.extraLines, money);

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>${escapeHtml(documentFilenameBase(doc))}</title>
<style>${LETTERHEAD_STYLES}</style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      <div class="header-row">
        <div>
          ${doc.businessName ? `<p class="business-name">${escapeHtml(doc.businessName)}</p>` : ""}
          ${doc.physicalAddress ? `<p class="muted">${escapeHtml(doc.physicalAddress)}</p>` : ""}
          ${doc.primaryPhone ? `<p class="muted">${escapeHtml(doc.primaryPhone)}</p>` : ""}
        </div>
        <div>
          <p class="doc-title">QUOTATION</p>
          <p class="muted" style="text-align:right;">${escapeHtml(doc.documentNumber ?? "-")}</p>
          <div style="text-align:right;"><span class="badge">${escapeHtml(QUOTATION_STATUS_LABEL[doc.quotationStatus ?? ""] ?? doc.quotationStatus ?? "-")}</span></div>
        </div>
      </div>
    </div>

    <div class="bill-to">
      <p class="label">Quoted To</p>
      <p class="name">${escapeHtml(doc.customerName ?? "-")}</p>
    </div>

    <table class="meta-table">
      <thead>
        <tr><th>Date Prepared</th><th>Valid Until</th>${doc.includeBusinessInfo ? `<th>Prepared By</th>` : ""}</tr>
      </thead>
      <tbody>
        <tr>
          <td>${formatDate(doc.dateLabel)}</td>
          <td>${doc.validUntil ? formatDate(doc.validUntil) : "No expiry"}</td>
          ${doc.includeBusinessInfo ? `<td>${escapeHtml(doc.employeeName)}</td>` : ""}
        </tr>
      </tbody>
    </table>

    ${
      (() => {
        const days = daysBetween(doc.dateLabel, doc.validUntil);
        return days === null ? "" : `<p class="payment-terms">Quotation expires within ${days} day${days === 1 ? "" : "s"}</p>`;
      })()
    }

    <div class="items-frame">
      <table class="items-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Product</th>
            <th class="center">Qty</th>
            <th class="right">Unit Price</th>
            <th class="right">Discount</th>
            <th class="right">Line Total</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>
      <div class="items-spacer"></div>
      <table class="totals-table">
        <tr><td>Subtotal</td><td>${money(doc.subtotalCents)}</td></tr>
        ${doc.discountAmountCents > 0 ? `<tr><td>Discount</td><td>-${money(doc.discountAmountCents)}</td></tr>` : ""}
        ${doc.includeTaxBreakdown && doc.addedTaxCents > 0 ? `<tr><td>Total Tax</td><td>${money(doc.addedTaxCents)}</td></tr>` : ""}
        <tr class="grand"><td>Total</td><td>${money(doc.grandTotalCents)}</td></tr>
      </table>
    </div>

    ${doc.includeTaxBreakdown ? buildTaxBreakdownHtml(doc.taxBreakdown, doc.vatRatePercent, (cents) => money(cents)) : ""}

    ${doc.notes ? `<div class="notes"><strong>Notes</strong><p>${escapeHtml(doc.notes)}</p></div>` : ""}

    ${doc.notesSections.map((section) => `<div class="notes"><strong>${escapeHtml(section.title)}</strong><p>${escapeHtml(section.body)}</p></div>`).join("")}

    <div class="terms">
      ${
        doc.validUntil
          ? `This quotation is valid until ${formatDate(doc.validUntil)}.`
          : `This quotation does not have an expiry date.`
      } Prices, discounts, and availability
      are subject to confirmation at the time of order. Acceptance of this quotation does not reserve stock.
    </div>

    <div class="signatures">
      <div class="signature">
        <div class="line">Customer Signature &amp; Date</div>
      </div>
      <div class="signature">
        <div class="line">Authorized Signature &amp; Date</div>
      </div>
    </div>

    <div class="footer">${escapeHtml(doc.receiptFooter ?? "Thank you for considering us!")}</div>
  </div>
</body>
</html>`;
}

/** The goods it carries — name, brand / category, quantity; never a price. */
function deliveryGoodsHtml(doc: SharedDeliveryNoteResult): string {
  if (doc.goods.length === 0) return "";
  return `<div class="divider"></div>
    <p class="section-label">Goods</p>
    ${doc.goods
      .map(
        (good) => `<div class="goods-row">
        <span class="goods-name">${escapeHtml(good.name)}${good.detail ? `<span class="goods-detail">${escapeHtml(good.detail)}</span>` : ""}</span>
        <span class="goods-qty">${escapeHtml(good.quantity)}</span>
      </div>`,
      )
      .join("")}
    <div class="divider"></div>`;
}

/** DD/MM/YYYY from an ISO date or date-time; null stays null. */
function formDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const day = value.slice(0, 10).split("-");
  return day.length === 3 ? `${day[2]}/${day[1]}/${day[0]}` : null;
}

/**
 * The client's own delivery-note form (custom profile feature "formDeliveryNote"): Delivery Note No.
 * and Date (one line each); Customer Details; a No. / Product / Qty table with the total units
 * shipped; Logistic Details (entered when the goods are dispatched: delivery.logistics); small rider
 * cards; the delivery confirmation; driver and customer signatures; a thank-you band. No storefront
 * details. Anything not on record is a blank line to fill by hand.
 */
function buildFormDeliveryNoteHtml(doc: SharedDeliveryNoteResult): string {
  const riders = doc.riderName
    ? [{ name: doc.riderName, phone: doc.riderPhone, vehicleDescription: doc.riderVehicleDescription }, ...doc.otherRiderDetails]
    : [];
  const logistics = doc.logistics ?? {};
  const location = [doc.deliveryAddress, doc.town, doc.country].filter(Boolean).join(", ");
  const deliveryDate = formDate(logistics.deliveryDate) ?? formDate(doc.plannedDeliveryDate);
  const time = formTime(logistics.deliveryTime);
  const totalUnits = Math.round(doc.goods.reduce((sum, good) => sum + (Number.parseFloat(good.quantity) || 0), 0) * 1000) / 1000;
  const line = (value: string | null | undefined) => (value ? `<span class="filled">${escapeHtml(value)}</span>` : '<span class="blank"></span>');
  const goodsRows = doc.goods
    .map(
      (good, index) => `<tr>
        <td class="num">${index + 1}</td>
        <td>${escapeHtml(good.name)}${good.detail ? `<div class="detail">${escapeHtml(good.detail)}</div>` : ""}</td>
        <td class="qty">${escapeHtml(good.quantity)}</td>
      </tr>`,
    )
    .join("");
  const riderCards = riders
    .map(
      (rider, index) => `<div class="rider">
        <span class="rider-label">${riders.length > 1 ? `Rider ${index + 1}` : "Rider"}</span>
        <b>${escapeHtml(rider.name)}</b>${rider.phone ? `<br />${escapeHtml(rider.phone)}` : ""}${rider.vehicleDescription ? `<br />${escapeHtml(rider.vehicleDescription)}` : ""}
      </div>`,
    )
    .join("");

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>${escapeHtml(documentFilenameBase(doc))}</title>
<style>
  * { box-sizing: border-box; }
  @page { size: A4 portrait; margin: 12mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111; margin: 0; }
  .sheet { max-width: 186mm; margin: 0 auto; }
  .title { background: #0b3d91; color: #fff; text-align: center; font-size: 30px; font-weight: 800; letter-spacing: 1px; border-radius: 10px; padding: 10px 0; margin: 0 auto 16px; width: 70%; }
  .meta { font-size: 15px; margin-bottom: 14px; }
  .meta .row { grid-template-columns: 44mm 1fr; max-width: 120mm; }
  .filled { border-bottom: 1.5px solid #111; padding: 0 6px 1px; font-weight: 700; display: inline-block; }
  .blank { border-bottom: 1.5px solid #111; display: inline-block; height: 18px; }
  .section { margin-bottom: 14px; }
  .tab { display: inline-block; background: #0b3d91; color: #fff; font-weight: 800; font-size: 16px; padding: 6px 16px; border-radius: 8px 8px 0 0; min-width: 52%; }
  .box { border: 1.5px solid #0b3d91; border-radius: 0 8px 8px 8px; padding: 10px 14px; }
  .row { display: grid; grid-template-columns: 44mm 6mm 1fr; align-items: end; font-size: 15px; padding: 5px 0; }
  .row .blank, .row .filled { width: 100%; }
  .stack { font-size: 15px; padding: 4px 0; }
  .stack > span:first-child { display: block; font-size: 12px; color: #555; margin-bottom: 2px; }
  .stack .blank, .stack .filled { width: 100%; }
  .row .time { display: flex; align-items: flex-end; gap: 10px; }
  .row .time .blank { width: 45mm; }
  table { width: 100%; border-collapse: separate; border-spacing: 0; border: 1.5px solid #0b3d91; border-radius: 8px; overflow: hidden; font-size: 14px; }
  th { background: #0b3d91; color: #fff; font-size: 15px; padding: 8px; text-align: left; }
  td { border-top: 1px solid #0b3d91; padding: 7px 8px; vertical-align: top; height: 30px; }
  th + th, td + td { border-left: 1px solid #0b3d91; }
  th.num, td.num { width: 14mm; text-align: center; }
  th.qty, td.qty { width: 28mm; text-align: center; font-weight: 700; }
  tr.total td { border-top: 1.5px solid #0b3d91; font-weight: 800; }
  tr.total td.label { text-align: right; }
  .detail { font-size: 11px; color: #555; margin-top: 2px; }
  .riders { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 8px; }
  .rider { border: 1px solid #cfcfcf; border-radius: 6px; padding: 6px 10px; font-size: 12px; color: #444; line-height: 1.35; }
  .rider b { color: #111; }
  .rider-label { display: block; font-size: 10px; font-weight: 700; letter-spacing: 0.5px; text-transform: uppercase; color: #888; }
  .confirm { text-align: center; font-size: 14px; margin: 18px 0 34px; }
  .signs { display: flex; justify-content: space-between; gap: 30px; }
  .signs div { flex: 1; text-align: center; font-weight: 700; font-size: 14px; }
  .signs div::before { content: ""; display: block; border-top: 1.5px solid #111; margin-bottom: 6px; }
  .thanks { margin-top: 22px; background: #0b3d91; color: #fff; text-align: center; font-style: italic; font-weight: 700; font-size: 18px; font-family: Georgia, serif; border-radius: 10px; padding: 8px 0; }
  .delivered { color: #1f9d55; font-weight: 800; text-align: right; font-size: 13px; }
</style>
</head>
<body>
  <div class="sheet">
    <div class="title">DELIVERY NOTE</div>
    <div class="meta">
      <div class="row"><span>Delivery Note No.:</span>${line(doc.deliveryNoteNumber)}</div>
      <div class="row"><span>Date:</span>${line(formDate(doc.dateLabel))}</div>
    </div>

    <div class="section">
      <div class="tab">Customer Details</div>
      <div class="box">
        <div class="stack"><span>Customer Name</span>${line(doc.customerName ?? doc.recipientName)}</div>
        <div class="stack"><span>Customer Location</span>${line(location)}</div>
        <div class="stack"><span>Contact</span>${line(logistics.customerPhone)}</div>
        ${logistics.customerPhone2 ? `<div class="stack"><span>Secondary Contact</span>${line(logistics.customerPhone2)}</div>` : ""}
        ${doc.customerName && doc.recipientName && doc.recipientName !== doc.customerName ? `<div class="stack"><span>Received By</span>${line(doc.recipientName)}</div>` : ""}
      </div>
    </div>

    <div class="section">
      <table>
        <thead><tr><th class="num">No.</th><th>Product</th><th class="qty">Qty</th></tr></thead>
        <tbody>${goodsRows}<tr class="total"><td></td><td class="label">Total</td><td class="qty">${totalUnits}</td></tr></tbody>
      </table>
    </div>

    <div class="section">
      <div class="tab">Logistic Details</div>
      <div class="box">
        <div class="row"><span>Delivery Mode</span><span>:</span>${line(logistics.mode)}</div>
        <div class="row"><span>Vehicle No.</span><span>:</span>${line(logistics.vehicleNo)}</div>
        <div class="row"><span>Driver Name</span><span>:</span>${line(logistics.driverName)}</div>
        <div class="row"><span>Contact</span><span>:</span>${line(logistics.contactPhone)}</div>
        ${logistics.contactPhone2 ? `<div class="row"><span>Secondary Contact</span><span>:</span>${line(logistics.contactPhone2)}</div>` : ""}
        <div class="row"><span>Delivery Date</span><span>:</span>${line(deliveryDate)}</div>
        <div class="row"><span>Time of Delivery</span><span>:</span>${time ? line(time) : '<span class="time"><span class="blank"></span> AM / PM</span>'}</div>
        ${doc.deliveryNotes ? `<div class="row"><span>Notes</span><span>:</span>${line(doc.deliveryNotes)}</div>` : ""}
      </div>
      ${doc.isDelivered ? '<div class="delivered">DELIVERED</div>' : ""}
      ${riderCards ? `<div class="riders">${riderCards}</div>` : ""}
    </div>

    <div class="confirm">We hereby confirm that the above items have been delivered<br />to the customer at the stated location.</div>
    <div class="signs"><div>Driver's Signature</div><div>Customer's Signature</div></div>
    <div class="thanks">Thank you for your business!</div>
  </div>
</body>
</html>`;
}

/** "14:30" → "2:30 PM"; null stays null. */
function formTime(value: string | null | undefined): string | null {
  const match = value?.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hours = Number(match[1]);
  return `${hours % 12 || 12}:${match[2]} ${hours < 12 ? "AM" : "PM"}`;
}

/** "RIDER", or "RIDER 1", "RIDER 2"… each in full with a line between, when more than one goes. */
function deliveryRidersHtml(doc: SharedDeliveryNoteResult): string {
  const riders = doc.riderName
    ? [{ name: doc.riderName, phone: doc.riderPhone, company: doc.riderCompany, vehicleDescription: doc.riderVehicleDescription }, ...doc.otherRiderDetails]
    : [];
  if (riders.length === 0) return `<p class="section-label">Rider</p>${deliveryField("Name", "Not assigned")}`;
  return riders
    .map(
      (rider, index) => `${index > 0 ? '<div class="divider"></div>' : ""}
    <p class="section-label">${riders.length > 1 ? `Rider ${index + 1}` : "Rider"}</p>
    ${deliveryField("Name", rider.name)}
    ${deliveryField("Phone", rider.phone)}
    ${deliveryField("Company", rider.company)}
    ${deliveryField("Vehicle", rider.vehicleDescription)}`,
    )
    .join("");
}

function deliveryField(label: string, value: string | null): string {
  if (!value) return "";
  return `
      <div class="field">
        <span class="field-label">${escapeHtml(label)}</span>
        <span class="field-value">${escapeHtml(value)}</span>
      </div>`;
}

/** Mirrors buildDeliveryNoteHtml's regular ("card") layout — the rotated-thermal-strip variant only
 * ever exists for a live USB print job, never for anything shareable. Sized to actually fill most of
 * an A4 page (180mm of ~210mm width) rather than the earlier 100mm card that left the page looking
 * almost entirely blank — same dashed-card identity, just scaled up. */
function buildDeliveryNoteDocumentHtml(doc: SharedDeliveryNoteResult): string {
  // A business's own delivery-note form (custom profile feature "formDeliveryNote").
  if (hasProfileFeature((doc as { customProfiles?: string[] }).customProfiles, "formDeliveryNote")) return buildFormDeliveryNoteHtml(doc);
  const townCountry = [doc.town, doc.country].filter(Boolean).join(", ");

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>${escapeHtml(documentFilenameBase(doc))}</title>
<style>
  * { box-sizing: border-box; }
  @page { size: A4 portrait; margin: 0; }
  html, body { height: 100%; }
  body {
    font-family: Arial, Helvetica, sans-serif; color: #1c1710; margin: 0;
    display: flex; align-items: center; justify-content: center; min-height: 100vh;
  }
  .card {
    width: 180mm;
    border: 3px dashed #83795f;
    border-radius: 10px;
    padding: 28px 36px 24px;
  }
  .header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; border-bottom: 3px solid #061e64; padding-bottom: 14px; }
  .business-name { font-size: 20px; font-weight: bold; color: #061e64; margin: 0; }
  .muted { color: #83795f; font-size: 15px; margin: 3px 0 0; }
  .doc-title { font-size: 22px; font-weight: bold; text-align: right; color: #061e64; margin: 0; letter-spacing: 1px; }
  .doc-number { font-size: 16px; font-weight: bold; text-align: right; color: #83795f; margin-top: 4px; }
  .badge { display: inline-block; margin-top: 8px; padding: 4px 14px; border-radius: 999px; font-size: 13px; font-weight: bold; text-transform: uppercase; background: #1f9d55; color: #fff; }
  .section-label { margin: 18px 0 8px; font-size: 15px; text-transform: uppercase; letter-spacing: 1px; font-weight: bold; color: #061e64; }
  .field { display: flex; gap: 14px; padding: 6px 0; border-bottom: 1px dotted #ddd5c2; }
  .field-label { flex: 0 0 110px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.4px; color: #83795f; font-weight: bold; padding-top: 2px; }
  .field-value { flex: 1; font-size: 18px; font-weight: 700; color: #1c1710; line-height: 1.3; word-break: break-word; }
  .recipient-name .field-value { font-size: 24px; }
  .divider { margin-top: 18px; border-top: 1px dashed #ddd5c2; }
  .goods-row { display: flex; gap: 14px; align-items: baseline; padding: 6px 0; border-bottom: 1px dotted #ddd5c2; }
  .goods-name { flex: 1; font-size: 17px; font-weight: 700; color: #1c1710; word-break: break-word; }
  .goods-detail { display: block; font-size: 13px; font-weight: bold; color: #83795f; margin-top: 2px; }
  .goods-qty { flex: 0 0 auto; font-size: 18px; font-weight: 700; color: #061e64; }
  .footer { margin-top: 16px; display: flex; justify-content: space-between; font-size: 13px; color: #83795f; }
</style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div>
        ${doc.businessName ? `<p class="business-name">${escapeHtml(doc.businessName)}</p>` : ""}
        ${doc.primaryPhone ? `<p class="muted">${escapeHtml(doc.primaryPhone)}</p>` : ""}
      </div>
      <div>
        <p class="doc-title">DELIVERY NOTE</p>
        <p class="doc-number">${escapeHtml(doc.deliveryNoteNumber)}</p>
        ${doc.isDelivered ? `<div style="text-align:right;"><span class="badge">Delivered</span></div>` : ""}
      </div>
    </div>

    <p class="section-label">Deliver To</p>
    <div class="recipient-name">${deliveryField("Recipient", doc.recipientName)}</div>
    ${deliveryField("Address", doc.deliveryAddress)}
    ${deliveryField("Town", townCountry || null)}
    ${deliveryField("Notes", doc.deliveryNotes)}

    ${deliveryGoodsHtml(doc)}

    ${deliveryRidersHtml(doc)}

    <div class="divider"></div>
    <div class="footer">
      <span>${escapeHtml(doc.sourceDocumentLabel)}: ${escapeHtml(doc.sourceDocumentNumber ?? "-")}</span>
      <span>${escapeHtml(formatDateTime(doc.dateLabel))}</span>
    </div>
  </div>
</body>
</html>`;
}

/** Same letterhead visual language as the invoice document — statements have no per-storefront
 * identity to show (see share-service.ts's own note on this), so there's no logo/location block at
 * all here, matching DESKTOP's own buildStatementHtml exactly. */
function buildStatementDocumentHtml(doc: SharedStatementResult): string {
  const money = (cents: number): string => formatMoney(cents, doc.currency);

  const rows =
    doc.invoices
      .map(
        (invoice, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${escapeHtml(invoice.invoiceNumber ?? "-")}</td>
        <td>${formatDate(invoice.invoiceDate)}</td>
        <td>${formatDate(invoice.dueDate)}</td>
        <td class="right">${money(invoice.grandTotalCents)}</td>
        <td class="right">${money(invoice.amountPaidCents)}</td>
        <td class="right">${money(invoice.balanceDueCents)}</td>
        <td>${paymentDeadlineBadge(doc.customProfiles, invoice.paymentStatus, invoice.dueDate, invoice.balanceDueCents)}</td>
      </tr>`,
      )
      .join("") || `<tr><td colspan="8" class="center muted" style="padding:16px 4px;">No outstanding invoices</td></tr>`;

  const availableCreditCents = doc.creditLimitCents !== null ? Math.max(0, doc.creditLimitCents - doc.totalOutstandingCents) : null;

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>${escapeHtml(documentFilenameBase(doc))}</title>
<style>${LETTERHEAD_STYLES}</style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      <div class="header-row">
        <div>
          ${doc.businessName ? `<p class="business-name">${escapeHtml(doc.businessName)}</p>` : ""}
          ${doc.physicalAddress ? `<p class="muted">${escapeHtml(doc.physicalAddress)}</p>` : ""}
          ${doc.primaryPhone ? `<p class="muted">${escapeHtml(doc.primaryPhone)}</p>` : ""}
        </div>
        <div>
          <p class="invoice-title">STATEMENT</p>
          <p class="muted" style="text-align:right;">${formatDate(doc.generatedAt)}</p>
        </div>
      </div>
    </div>

    <div class="bill-to">
      <p class="label">Statement For</p>
      <p class="name">${escapeHtml(doc.customerName)}</p>
      <p class="muted">${escapeHtml(doc.customerPhone)}</p>
      ${doc.customerEmail ? `<p class="muted">${escapeHtml(doc.customerEmail)}</p>` : ""}
    </div>

    ${
      doc.creditLimitCents !== null && availableCreditCents !== null
        ? `<table class="meta-table">
      <thead>
        <tr><th>Credit Limit</th><th>Available Credit</th></tr>
      </thead>
      <tbody>
        <tr><td>${money(doc.creditLimitCents)}</td><td>${money(availableCreditCents)}</td></tr>
      </tbody>
    </table>`
        : ""
    }

    <div class="items-frame">
      <table class="items-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Invoice</th>
            <th>Date</th>
            <th>Due</th>
            <th class="right">Total</th>
            <th class="right">Paid</th>
            <th class="right">Balance</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="items-spacer"></div>
      <table class="totals-table">
        <tr><td>Total Invoiced</td><td>${money(doc.totalInvoicedCents)}</td></tr>
        <tr><td>Total Paid</td><td>${money(doc.totalPaidCents)}</td></tr>
        <tr class="balance"><td>Total Outstanding</td><td>${money(doc.totalOutstandingCents)}</td></tr>
      </table>
    </div>

    ${doc.businessName ? `<div class="footer">Generated by ${escapeHtml(doc.businessName)} — please settle outstanding invoices at your earliest convenience.</div>` : ""}
  </div>
</body>
</html>`;
}
