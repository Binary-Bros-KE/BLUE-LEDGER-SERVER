import type { Prisma } from "@prisma/client";
import ExcelJS from "exceljs";
import { z } from "zod";
import { hasProfileFeature, invoiceNotesLabel } from "../lib/custom-profiles.js";
import { HttpError } from "../lib/http-error.js";
import { assertMayUseCustomer, ownCustomersWhere, ownRecordsInTx, type RecordsViewer } from "../lib/own-records.js";
import { rolePermissions } from "../lib/role-defaults.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { buildHistory } from "./customer-balance-history-service.js";

/**
 * Excel exports "with full details", laid out like the client's own working sheet (the one their
 * carry-over balances were imported from): customer, region, location and salesperson next to every
 * figure, the delivery date, credit days, overdue date and overdue days.
 *  - invoices: every invoice (orders and carry-over balances included), one row each; a business with
 *    Customer Order Requests (custom profile "orderApprovals") gets its orders only;
 *  - statement: one customer's every line with the running balance, their details on top;
 *  - debtors sheet: the client's daily sheet for one date, one row per customer (B/C Before,
 *    Delivered Today, Paid Today, B/C Now; owed amounts are negative, as in their sheet).
 * Built here once for the phone and the desktop alike. Someone restricted to their own customers
 * ("ownRecordsOnly") gets only theirs.
 */

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const invoicesSchema = z.object({ from: dateSchema.optional(), to: dateSchema.optional() });
const debtorsSchema = z.object({ date: dateSchema.optional() });

/** exportsBlocked: custom profile "superAdminExports" and not a Super Admin. */
type Viewer = RecordsViewer & { name: string; exportsBlocked: boolean };
type CustomerRow = { id: string; name: string; customerCode: string; phone: string; salesRegion: string | null; physicalAddress: string | null; createdBy: string | null; handlerIds: string[] };

const DAY_MS = 24 * 60 * 60 * 1000;
const money = (cents: number) => Math.round(cents) / 100;

async function loadViewer(tx: Prisma.TransactionClient, tenantId: string, employeeId: string): Promise<Viewer> {
  const employee = await tx.employee.findFirst({ where: { id: employeeId, tenantId, status: "active" } });
  if (!employee) throw new HttpError(403, "This account is no longer active");
  const role = employee.roleId ? await tx.role.findUnique({ where: { id: employee.roleId } }) : null;
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  return {
    employeeId,
    name: `${employee.firstName} ${employee.lastName}`.trim(),
    exportsBlocked: hasProfileFeature(tenant?.customProfiles, "superAdminExports") && !(role?.isSuperAdmin ?? false),
    isSuperAdmin: role?.isSuperAdmin ?? false,
    permissions: rolePermissions(role?.permissionsJson, role?.roleName),
  };
}

function requireAny(viewer: Viewer, grants: Array<[string, string]>, what: string): void {
  if (viewer.exportsBlocked) throw new HttpError(403, "Only a Super Admin can export files at this business");
  if (viewer.isSuperAdmin || grants.some(([module, action]) => viewer.permissions?.[module]?.includes(action))) return;
  throw new HttpError(403, `You don't have permission to export ${what}`);
}

/** YYYY-MM-DD of an instant in the business's timezone. */
function localDate(at: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

function daysBetween(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / DAY_MS);
}

/** The salespeople on a customer, first names, as the client writes them ("Rodgers/James"). */
function salesPeople(customer: CustomerRow | undefined, firstName: Map<string, string>): string {
  if (!customer) return "";
  return [...new Set([customer.createdBy, ...customer.handlerIds].filter((id): id is string => Boolean(id)))]
    .map((id) => firstName.get(id))
    .filter(Boolean)
    .join("/");
}

async function context(tx: Prisma.TransactionClient, tenantId: string, viewer: Viewer) {
  const own = await ownRecordsInTx(tx, tenantId, viewer);
  const [tenant, customers, employees] = await Promise.all([
    tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, timezone: true, currency: true, customProfiles: true } }),
    tx.customer.findMany({
      where: { tenantId, ...(own ? ownCustomersWhere(own) : {}) },
      select: { id: true, name: true, customerCode: true, phone: true, salesRegion: true, physicalAddress: true, createdBy: true, handlerIds: true },
      orderBy: { name: "asc" },
    }),
    tx.employee.findMany({ where: { tenantId }, select: { id: true, firstName: true, lastName: true } }),
  ]);
  return {
    tenant,
    customers,
    customerById: new Map(customers.map((c) => [c.id, c])),
    firstName: new Map(employees.map((e) => [e.id, e.firstName])),
    fullName: new Map(employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()])),
  };
}

// ---------------------------------------------------------------------------------------------------
// Workbook helpers
// ---------------------------------------------------------------------------------------------------

type Column = { header: string; key: string; width: number; money?: boolean; date?: boolean };

function sheetWith(workbook: ExcelJS.Workbook, name: string, columns: Column[], titleLines: string[]): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet(name);
  for (const line of titleLines) {
    const row = sheet.addRow([line]);
    row.font = { bold: row.number === 1, size: row.number === 1 ? 13 : 10 };
  }
  if (titleLines.length) sheet.addRow([]);
  const header = sheet.addRow(columns.map((c) => c.header));
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0B2A6F" } };
    cell.alignment = { vertical: "middle", wrapText: true };
  });
  columns.forEach((column, index) => {
    const col = sheet.getColumn(index + 1);
    col.width = column.width;
    if (column.money) col.numFmt = "#,##0.00;[Red]-#,##0.00";
  });
  sheet.views = [{ state: "frozen", ySplit: header.number }];
  return sheet;
}

function addRows(sheet: ExcelJS.Worksheet, columns: Column[], rows: Array<Record<string, unknown>>): void {
  for (const data of rows) sheet.addRow(columns.map((c) => data[c.key] ?? null));
}

async function toBuffer(workbook: ExcelJS.Workbook): Promise<Buffer> {
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export type ExcelFile = { fileName: string; base64: string };

// ---------------------------------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------------------------------

const INVOICE_COLUMNS: Column[] = [
  { header: "No.", key: "no", width: 6 },
  { header: "Invoice Date", key: "date", width: 12 },
  { header: "Invoice No.", key: "invoiceNumber", width: 18 },
  { header: "Order No.", key: "orderNumber", width: 11 },
  { header: "Type", key: "type", width: 14 },
  { header: "Customer Name", key: "customer", width: 26 },
  { header: "Customer Code", key: "customerCode", width: 15 },
  { header: "Phone", key: "phone", width: 14 },
  { header: "Region", key: "region", width: 12 },
  { header: "Location", key: "location", width: 20 },
  { header: "Sales Person", key: "salesPerson", width: 16 },
  { header: "Recorded By", key: "recordedBy", width: 16 },
  { header: "Products", key: "products", width: 60 },
  { header: "Total", key: "total", width: 13, money: true },
  { header: "Paid", key: "paid", width: 13, money: true },
  { header: "Balance", key: "balance", width: 13, money: true },
  { header: "Status", key: "status", width: 11 },
  { header: "Delivery Date", key: "deliveryDate", width: 12 },
  { header: "Credit Days", key: "creditDays", width: 8 },
  { header: "Overdue Date", key: "dueDate", width: 12 },
  { header: "Overdue Days", key: "overdueDays", width: 9 },
  { header: "Notes", key: "notes", width: 30 },
];

export async function exportInvoices(tenantId: string, employeeId: string, input: unknown): Promise<ExcelFile> {
  const { from, to } = invoicesSchema.parse(input ?? {});
  return withTenantContext(
    tenantId,
    async (tx) => {
      const viewer = await loadViewer(tx, tenantId, employeeId);
      requireAny(viewer, [["sales", "view"], ["order_requests", "view"], ["order_requests", "create"], ["order_requests", "approve"], ["reports", "view"]], "invoices");
      const c = await context(tx, tenantId, viewer);
      const today = localDate(new Date(), c.tenant.timezone);
      const own = await ownRecordsInTx(tx, tenantId, viewer);
      const sales = await tx.sale.findMany({
        where: {
          tenantId,
          invoiceNumber: { not: null },
          saleStatus: "completed",
          ...(own ? { customerId: { in: c.customers.map((cu) => cu.id) } } : {}),
        },
        select: {
          id: true, invoiceNumber: true, customerId: true, employeeId: true, completedAt: true, localCreatedAt: true, dueDate: true,
          grandTotalCents: true, amountPaidCents: true, paymentStatus: true, items: true, delivery: true, isBalanceForward: true, notes: true,
        },
        orderBy: { completedAt: "asc" },
      });
      const voided = new Set((await tx.saleVoid.findMany({ where: { tenantId, status: "approved" }, select: { saleId: true } })).map((v) => v.saleId));
      const orders = await tx.orderRequest.findMany({ where: { tenantId, saleId: { in: sales.map((s) => s.id) } }, select: { saleId: true, requestNumber: true, payload: true } });
      const orderBySale = new Map(orders.map((o) => [o.saleId, o]));
      // Order businesses want their orders only: no carry-over balances or invoices made without an order.
      const ordersOnly = hasProfileFeature(c.tenant.customProfiles, "orderApprovals");
      const priceText = (cents: number) => money(cents).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const productIds = [...new Set(sales.flatMap((s) => (Array.isArray(s.items) ? (s.items as Array<{ productId?: string }>) : []).map((i) => i.productId ?? "")))];
      const products = await tx.product.findMany({ where: { tenantId, id: { in: productIds } }, select: { id: true, name: true } });
      const productName = new Map(products.map((p) => [p.id, p.name]));

      const rows: Array<Record<string, unknown>> = [];
      for (const sale of sales) {
        if (voided.has(sale.id)) continue;
        if (ordersOnly && !orderBySale.has(sale.id)) continue;
        const date = localDate(sale.completedAt ?? sale.localCreatedAt, c.tenant.timezone);
        if ((from && date < from) || (to && date > to)) continue;
        const customer = sale.customerId ? c.customerById.get(sale.customerId) : undefined;
        const order = orderBySale.get(sale.id);
        const orderPayload = order?.payload as { deliveryDate?: string } | undefined;
        const delivery = sale.delivery as { deliveredAt?: string; logistics?: { deliveryDate?: string } } | null;
        const deliveryDate = delivery?.deliveredAt ? localDate(new Date(delivery.deliveredAt), c.tenant.timezone) : (delivery?.logistics?.deliveryDate || orderPayload?.deliveryDate || (sale.isBalanceForward ? date : ""));
        const cancelled = sale.paymentStatus === "cancelled";
        const balance = cancelled ? 0 : Math.max(0, sale.grandTotalCents - sale.amountPaidCents);
        const lines = (Array.isArray(sale.items) ? (sale.items as Array<{ productId?: string; quantity?: number; unitPriceCents?: number; lineTotalCents?: number }>) : [])
          .map((line) => {
            // The price actually charged (the line total over the quantity: discounts and tax included),
            // not the list unitPriceCents, so price x quantity always equals the line.
            const quantity = line.quantity ?? 0;
            const lineCents = line.lineTotalCents ?? (line.unitPriceCents ?? 0) * quantity;
            return `${productName.get(line.productId ?? "") ?? "Item"} x${quantity} @ ${priceText(quantity ? lineCents / quantity : 0)} = ${priceText(lineCents)}`;
          })
          .join("; ");
        rows.push({
          no: rows.length + 1,
          date,
          invoiceNumber: sale.invoiceNumber,
          orderNumber: order?.requestNumber ?? "",
          type: sale.isBalanceForward ? "Carry-over" : order ? "Order" : "Invoice",
          customer: customer?.name ?? "",
          customerCode: customer?.customerCode ?? "",
          phone: customer?.phone ?? "",
          region: customer?.salesRegion ?? "",
          location: customer?.physicalAddress ?? "",
          salesPerson: salesPeople(customer, c.firstName),
          recordedBy: c.fullName.get(sale.employeeId) ?? "",
          products: lines,
          total: money(sale.grandTotalCents),
          paid: money(sale.amountPaidCents),
          balance: money(balance),
          status: cancelled ? "Cancelled" : sale.paymentStatus.charAt(0).toUpperCase() + sale.paymentStatus.slice(1),
          deliveryDate,
          creditDays: sale.dueDate ? Math.max(0, daysBetween(date, sale.dueDate)) : "",
          dueDate: sale.dueDate ?? "",
          overdueDays: sale.dueDate && balance > 0 ? Math.max(0, daysBetween(sale.dueDate, today)) : 0,
          notes: sale.notes ?? "",
        });
      }

      const workbook = new ExcelJS.Workbook();
      const period = from || to ? `${from ?? "start"} to ${to ?? today}` : `all, up to ${today}`;
      const title = ordersOnly ? "Orders" : "Invoices";
      // The notes column carries the business's own name for it ("Payment Information", paymentInfoNotes).
      const columns = INVOICE_COLUMNS.map((col) => (col.key === "notes" ? { ...col, header: invoiceNotesLabel(c.tenant.customProfiles) } : col));
      const sheet = sheetWith(workbook, title, columns, [`${c.tenant.name} — ${title}`, `Period: ${period} · Exported ${today} by ${viewer.name}`]);
      addRows(sheet, columns, rows);
      const totalRow = sheet.addRow(columns.map((col) => (col.key === "customer" ? "TOTAL" : col.key === "total" || col.key === "paid" || col.key === "balance" ? rows.reduce((sum, r) => sum + (r[col.key] as number), 0) : null)));
      totalRow.font = { bold: true };
      return { fileName: `${title}_${today}.xlsx`, base64: (await toBuffer(workbook)).toString("base64") };
    },
    { timeoutMs: 60_000 },
  );
}

// ---------------------------------------------------------------------------------------------------
// Customer statement
// ---------------------------------------------------------------------------------------------------

const STATEMENT_COLUMNS: Column[] = [
  { header: "Date", key: "date", width: 12 },
  { header: "Description", key: "title", width: 34 },
  { header: "Reference", key: "detail", width: 40 },
  { header: "Debit (Owed)", key: "debit", width: 14, money: true },
  { header: "Credit (Paid)", key: "credit", width: 14, money: true },
  { header: "Balance", key: "balance", width: 14, money: true },
  { header: "Recorded By", key: "byName", width: 18 },
];

export async function exportCustomerStatement(tenantId: string, employeeId: string, customerId: string): Promise<ExcelFile> {
  return withTenantContext(
    tenantId,
    async (tx) => {
      const viewer = await loadViewer(tx, tenantId, employeeId);
      requireAny(viewer, [["customers", "view"]], "customer statements");
      await assertMayUseCustomer(tx, tenantId, viewer, customerId);
      const c = await context(tx, tenantId, viewer);
      const customer = await tx.customer.findFirstOrThrow({
        where: { id: customerId, tenantId },
        select: { id: true, name: true, customerCode: true, phone: true, salesRegion: true, physicalAddress: true, createdBy: true, handlerIds: true },
      });
      const history = await buildHistory(tx, tenantId, customerId, Number.POSITIVE_INFINITY);
      const today = localDate(new Date(), c.tenant.timezone);

      const workbook = new ExcelJS.Workbook();
      const sheet = sheetWith(workbook, "Statement", STATEMENT_COLUMNS, [
        `${c.tenant.name} — Customer Statement`,
        `Customer: ${customer.name} (${customer.customerCode})`,
        `Phone: ${customer.phone} · Region: ${customer.salesRegion ?? "—"} · Location: ${customer.physicalAddress ?? "—"}`,
        `Sales Person: ${salesPeople(customer, c.firstName) || "—"} · Exported ${today} by ${viewer.name}`,
        `Balance owed: ${history.currency} ${(history.balanceCents / 100).toLocaleString("en-KE", { minimumFractionDigits: 2 })}`,
      ]);
      addRows(
        sheet,
        STATEMENT_COLUMNS,
        history.entries.map((entry) => ({
          date: localDate(new Date(entry.at), c.tenant.timezone),
          title: entry.title,
          detail: entry.detail ?? "",
          debit: entry.amountCents > 0 ? money(entry.amountCents) : null,
          credit: entry.amountCents < 0 ? money(-entry.amountCents) : null,
          balance: money(entry.balanceAfterCents),
          byName: entry.byName ?? "",
        })),
      );
      const safe = customer.name.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
      return { fileName: `Statement_${safe}_${today}.xlsx`, base64: (await toBuffer(workbook)).toString("base64") };
    },
    { timeoutMs: 60_000 },
  );
}

// ---------------------------------------------------------------------------------------------------
// Debtors sheet (the client's own daily layout)
// ---------------------------------------------------------------------------------------------------

const DEBTOR_COLUMNS: Column[] = [
  { header: "Date", key: "date", width: 12 },
  { header: "No.", key: "no", width: 6 },
  { header: "Customer Name", key: "customer", width: 26 },
  { header: "B/C Before", key: "before", width: 14, money: true },
  { header: "Delivered Today", key: "delivered", width: 14, money: true },
  { header: "Paid Today", key: "paid", width: 14, money: true },
  { header: "B/C Now", key: "now", width: 14, money: true },
  { header: "Delivery Date", key: "deliveryDate", width: 12 },
  { header: "Credit Days", key: "creditDays", width: 8 },
  { header: "Overdue Date", key: "dueDate", width: 12 },
  { header: "Overdue Days", key: "overdueDays", width: 9 },
  { header: "Region", key: "region", width: 12 },
  { header: "Location", key: "location", width: 20 },
  { header: "Sales Person", key: "salesPerson", width: 16 },
];

export async function exportDebtorsSheet(tenantId: string, employeeId: string, input: unknown): Promise<ExcelFile> {
  const parsed = debtorsSchema.parse(input ?? {});
  return withTenantContext(
    tenantId,
    async (tx) => {
      const viewer = await loadViewer(tx, tenantId, employeeId);
      requireAny(viewer, [["customers", "view"], ["reports", "view"]], "the debtors sheet");
      const c = await context(tx, tenantId, viewer);
      const day = parsed.date ?? localDate(new Date(), c.tenant.timezone);

      // Customers with any invoice at all; each one's full history decides the day's figures.
      const withInvoices = new Set(
        (
          await tx.sale.findMany({
            where: { tenantId, invoiceNumber: { not: null }, saleStatus: "completed", customerId: { in: c.customers.map((cu) => cu.id) } },
            select: { customerId: true },
            distinct: ["customerId"],
          })
        ).map((s) => s.customerId),
      );
      const rows: Array<Record<string, unknown>> = [];
      for (const customer of c.customers) {
        if (!withInvoices.has(customer.id)) continue;
        const history = await buildHistory(tx, tenantId, customer.id, Number.POSITIVE_INFINITY);
        let before = 0;
        let delivered = 0;
        let paid = 0;
        for (const entry of history.entries) {
          const date = localDate(new Date(entry.at), c.tenant.timezone);
          if (date < day) before += entry.amountCents;
          else if (date === day) {
            if (entry.amountCents > 0 && entry.kind !== "refund") delivered += entry.amountCents;
            else paid -= entry.amountCents;
          }
        }
        const now = before + delivered - paid;
        if (before === 0 && delivered === 0 && paid === 0 && now === 0) continue;

        // The oldest invoice still owing drives the delivery date, credit days and how overdue it is.
        const oldest = await tx.sale.findFirst({
          where: {
            tenantId, customerId: customer.id, invoiceNumber: { not: null }, saleStatus: "completed",
            paymentStatus: { notIn: ["cancelled", "paid"] },
          },
          orderBy: { completedAt: "asc" },
          select: { completedAt: true, localCreatedAt: true, dueDate: true, delivery: true },
        });
        const invoiceDate = oldest ? localDate(oldest.completedAt ?? oldest.localCreatedAt, c.tenant.timezone) : "";
        const deliveredAt = (oldest?.delivery as { deliveredAt?: string } | null)?.deliveredAt;
        rows.push({
          date: day,
          no: rows.length + 1,
          customer: customer.name,
          // Owed amounts negative, as in the client's sheet: B/C Now = B/C Before − Delivered + Paid.
          before: money(-before),
          delivered: money(delivered),
          paid: money(paid),
          now: money(-now),
          deliveryDate: deliveredAt ? localDate(new Date(deliveredAt), c.tenant.timezone) : invoiceDate,
          creditDays: oldest?.dueDate && invoiceDate ? Math.max(0, daysBetween(invoiceDate, oldest.dueDate)) : "",
          dueDate: oldest?.dueDate ?? "",
          overdueDays: oldest?.dueDate && now > 0 ? Math.max(0, daysBetween(oldest.dueDate, day)) : 0,
          region: customer.salesRegion ?? "",
          location: customer.physicalAddress ?? "",
          salesPerson: salesPeople(customer, c.firstName),
        });
      }

      const workbook = new ExcelJS.Workbook();
      const sheet = sheetWith(workbook, "Debtors", DEBTOR_COLUMNS, [`${c.tenant.name} — Debtors sheet ${day}`, `Exported by ${viewer.name}`]);
      addRows(sheet, DEBTOR_COLUMNS, rows);
      const totalRow = sheet.addRow(
        DEBTOR_COLUMNS.map((col) => (col.key === "customer" ? "TOTAL" : ["before", "delivered", "paid", "now"].includes(col.key) ? rows.reduce((sum, r) => sum + (r[col.key] as number), 0) : null)),
      );
      totalRow.font = { bold: true };
      return { fileName: `Debtors_${day}.xlsx`, base64: (await toBuffer(workbook)).toString("base64") };
    },
    { timeoutMs: 120_000 },
  );
}
