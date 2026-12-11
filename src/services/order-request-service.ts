import { assertWithinCreditLimit, creditStanding } from "../lib/credit-limit.js";
import { invoiceIdsWithPayment, paymentDateRangeSchema } from "../lib/invoice-payment-filter.js";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { hasProfileFeature } from "../lib/custom-profiles.js";
import { deleteDeliveryProof, readDeliveryProof, storeDeliveryProof } from "../lib/delivery-proofs.js";
import { HttpError, NotFoundError } from "../lib/http-error.js";
import { creditedValueForSale, settleCreditNote } from "../lib/invoice-credit.js";
import { deductSaleStock, resolveLineStockLocationIds, restockInvoiceStock } from "../lib/invoice-stock.js";
import { prepareMobileCart, sumServiceChargeFees, type PreparedMobileCartItem } from "../lib/mobile-cart.js";
import { buildDeliveryJson, createDeliveryCostExpenseIfNeeded, filledLogistics } from "../lib/mobile-delivery.js";
import { notifyPendingExpenses } from "./mobile-expenses-service.js";
import { composeDeliveryNote, type SharedDeliveryNoteResult } from "./share-service.js";
import { ensureEmployeeMobileSequence } from "../lib/mobile-numbering.js";
import { assertMayUseCustomer, ownRecordsInTx } from "../lib/own-records.js";
import { rolePermissions } from "../lib/role-defaults.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import { mobileInvoiceSchema } from "../schemas/mobile.js";
import {
  orderCustomerBalanceSchema,
  orderRequestCancelSchema,
  orderRequestCreateSchema,
  orderRequestListSchema,
  orderRequestRefundSchema,
  orderRequestRejectSchema,
  orderRequestReleaseSchema,
  orderRequestUpdateSchema,
  type OrderPaymentTermsInput,
  type OrderRequestContent,
  type OrderRequestPayload,
  type StoredPaymentTerms,
} from "../schemas/order-request.js";
import { buildSaleVerifications } from "./mpesa-verification-service.js";
import { OWNER_APP_DEVICE_ID, resolveMobileLocation } from "./mobile-checkout-service.js";
import { createInvoiceInTx } from "./mobile-invoices-service.js";
import { isStorefrontLocationType } from "./mobile-sales-service.js";
import { restockReturn } from "./mobile-sale-adjustments-service.js";
import { notifyEmployees } from "./sale-notification-service.js";

/**
 * Customer Order Requests — the custom profile feature "orderApprovals" (lib/custom-profiles.ts):
 *
 *   pending ──approve──▶ approved ──release──▶ released ──deliver──▶ delivered ──complete──▶ completed
 *      └─────reject───▶ rejected
 *
 * A request is an invoice that doesn't exist yet: no stock moves and no money is owed until it's
 * approved. Approval creates the real invoice (createInvoiceInTx, the phone's own invoice path) with
 * this request's id, deducting stock in the SAME transaction as the status change: if anything is
 * short the whole approval is undone and the request stays pending. The stock location then releases
 * the goods with a delivery note, marks them delivered, and an approver completes the order.
 *
 * Every step is ONE conditional UPDATE ("… WHERE status = <the step before>"), so of two people
 * pressing the same button at once exactly one succeeds and the other is told what happened; the
 * audit event is appended in that same statement. Phones and desktops both call these functions
 * (desktops through /order-requests with their device credentials), and permissions are checked here
 * from the employee's live role on every call.
 *
 * Permissions: order_requests view/create/edit/approve (approve also rejects and completes);
 * order_fulfilment view/edit (release with a delivery note, mark delivered). Super Admins can do all.
 * An employee with a branch only releases/delivers orders whose stock comes from that branch.
 */

export type OrderRequestStatus = "pending" | "rejected" | "approved" | "released" | "delivered" | "completed" | "cancelled";

type Actor = {
  id: string;
  name: string;
  branchId: string | null;
  isSuperAdmin: boolean;
  permissions: Record<string, string[]>;
  mobileDeviceSequence: number | null;
  /** Lower-case role name, set where it's needed to find Managers (employeesWho). */
  roleName?: string;
};

type OrderEvent = { at: string; by: string; byName: string; action: string; note: string | null };

type OrderRequestRow = Prisma.OrderRequestGetPayload<object>;

const NOT_ENABLED = "Customer Order Requests aren't enabled for this business";

function can(actor: Actor, module: "order_requests" | "order_fulfilment", action: string): boolean {
  return actor.isSuperAdmin || (actor.permissions[module]?.includes(action) ?? false);
}

/** Custom profile feature "plainOrderDocuments": the order (and the invoice it becomes) never shows
 * the tax breakdown or the storefront's details, whatever the form sent. */
async function applyPlainDocuments(tx: Prisma.TransactionClient, tenantId: string, content: OrderRequestContent): Promise<void> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  if (!hasProfileFeature(tenant?.customProfiles, "plainOrderDocuments")) return;
  content.includeTaxBreakdown = false;
  content.includeBusinessInfo = false;
}

function recordsViewer(actor: Actor): { employeeId: string; isSuperAdmin: boolean; permissions: Record<string, string[]> } {
  return { employeeId: actor.id, isSuperAdmin: actor.isSuperAdmin, permissions: actor.permissions };
}

function fullName(employee: { firstName: string; lastName: string }): string {
  return `${employee.firstName} ${employee.lastName}`.trim();
}

async function loadActor(tx: Prisma.TransactionClient, employeeId: string): Promise<Actor> {
  const employee = await tx.employee.findUnique({ where: { id: employeeId } });
  if (!employee || employee.status !== "active") throw new HttpError(403, "This account is no longer active. Contact your Super Admin.");
  const role = employee.roleId ? await tx.role.findUnique({ where: { id: employee.roleId } }) : null;
  return {
    id: employee.id,
    name: fullName(employee),
    branchId: employee.branchId,
    isSuperAdmin: role?.isSuperAdmin ?? false,
    permissions: rolePermissions(role?.permissionsJson, role?.roleName),
    roleName: role?.roleName.trim().toLowerCase() ?? "",
    mobileDeviceSequence: employee.mobileDeviceSequence,
  };
}

async function requireEnabled(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { customProfiles: true } });
  if (!hasProfileFeature(tenant.customProfiles, "orderApprovals")) throw new HttpError(403, NOT_ENABLED);
}

function requirePermission(actor: Actor, module: "order_requests" | "order_fulfilment", action: string, what: string): void {
  if (!can(actor, module, action)) throw new HttpError(403, `You don't have permission to ${what}`);
}

/** Whether this business runs Customer Order Requests at all. */
export async function orderApprovalsEnabled(tenantId: string): Promise<boolean> {
  const tenant = await withTenantContext(tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { customProfiles: true } }));
  return hasProfileFeature(tenant.customProfiles, "orderApprovals");
}

/**
 * The one guard every OTHER way of creating or changing an invoice goes through (new invoice, put on
 * account, quotation → invoice, duplicate, edit): with Customer Order Requests on, only someone who
 * can approve requests may do it directly — everyone else places a request. Nothing for a business
 * without the profile.
 */
export async function assertMayInvoiceDirectly(tenantId: string, employeeId: string): Promise<void> {
  await withTenantContext(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { customProfiles: true } });
    if (!hasProfileFeature(tenant.customProfiles, "orderApprovals")) return;
    const actor = await loadActor(tx, employeeId);
    if (!can(actor, "order_requests", "approve")) {
      throw new HttpError(403, "Orders at this business need approval: place a Customer Order Request instead.");
    }
  });
}

async function mainStoreId(tx: Prisma.TransactionClient, tenantId: string): Promise<string | null> {
  const mainStore = await tx.location.findFirst({ where: { tenantId, locationType: "distribution_center" }, select: { id: true } });
  return mainStore?.id ?? null;
}

/** Where an order's stock comes from: its storefront, or the Main Store. */
async function stockLocationOf(tx: Prisma.TransactionClient, tenantId: string, row: { stockSource: string; locationId: string }): Promise<string | null> {
  return row.stockSource === "main_store" ? mainStoreId(tx, tenantId) : row.locationId;
}

/** Someone with a branch only works orders whose stock leaves from that branch. */
function inFulfilmentScope(actor: Actor, stockLocationId: string | null): boolean {
  return actor.isSuperAdmin || actor.branchId === null || actor.branchId === stockLocationId;
}

/** Custom profile feature "orderDeliveryRequired": an order is placed (and edited) only with the
 * delivery details the cashier knows then: recipient, address, customer phone, delivery mode (the
 * delivery date is already required). Riders, vehicle and driver come at dispatch. */
async function requireDeliveryDetails(tx: Prisma.TransactionClient, tenantId: string, content: OrderRequestContent): Promise<void> {
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { customProfiles: true } });
  if (!hasProfileFeature(tenant.customProfiles, "orderDeliveryRequired")) return;
  const delivery = content.delivery;
  const missing: string[] = [];
  if (!delivery?.recipientName?.trim()) missing.push("recipient name");
  if (!delivery?.physicalAddress?.trim()) missing.push("delivery address");
  if (!delivery?.logistics?.customerPhone?.trim()) missing.push("customer phone");
  if (!delivery?.logistics?.mode?.trim()) missing.push("delivery mode");
  if (missing.length > 0) throw new HttpError(400, `Add the delivery details first: ${missing.join(", ")}`);
}

/** Custom profile "ridersAtDispatch": riders are picked at dispatch only, so an order placed or edited
 * carries none (an older app may still send them). */
async function dropRidersUntilDispatch(tx: Prisma.TransactionClient, tenantId: string, content: OrderRequestContent): Promise<void> {
  if (!content.delivery) return;
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { customProfiles: true } });
  if (hasProfileFeature(tenant.customProfiles, "ridersAtDispatch")) {
    delete content.delivery.riderId;
    delete content.delivery.otherRiderIds;
  }
  // Custom profile "deliveryCostAtDispatch": the delivery cost is entered at dispatch instead.
  if (hasProfileFeature(tenant.customProfiles, "deliveryCostAtDispatch")) content.delivery.costCents = 0;
}

async function ridersAtDispatch(tx: Prisma.TransactionClient, tenantId: string): Promise<boolean> {
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { customProfiles: true } });
  return hasProfileFeature(tenant.customProfiles, "ridersAtDispatch");
}

/** Validates and prices a request's content: real customer, real products and prices, a storefront
 * the requester may sell from, stock source allowed. Stock levels are checked only when asked. */
async function priceContent(
  tx: Prisma.TransactionClient,
  tenantId: string,
  requesterBranchId: string | null,
  content: OrderRequestContent,
  checkStock: boolean,
): Promise<{ payload: OrderRequestContent; locationId: string; totalCents: number; lines: PreparedMobileCartItem[] }> {
  const customer = await tx.customer.findUnique({ where: { id: content.customerId } });
  if (!customer || customer.tenantId !== tenantId) throw new NotFoundError("Customer not found");
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { vatRatePercent: true, pricesTaxInclusive: true } });
  const locationId = await resolveMobileLocation(tx, tenantId, requesterBranchId, content.locationId);
  // A branch is used as given (resolveMobileLocation): someone assigned to the Main Store (e.g. a
  // factory storekeeper) has no storefront to bill an order from.
  const billedFrom = await tx.location.findUnique({ where: { id: locationId }, select: { locationName: true, locationType: true } });
  if (!billedFrom || !isStorefrontLocationType(billedFrom.locationType)) {
    throw new HttpError(400, `Orders are billed from a storefront, and this account is assigned to "${billedFrom?.locationName ?? "another location"}". Place it from a storefront account.`);
  }
  const items = content.items.map((item) => ({ ...item, stockSource: content.stockSource }));
  const lineStockLocationIds = await resolveLineStockLocationIds(tx, tenantId, items.map(() => content.stockSource));
  const cart = await prepareMobileCart(tx, tenantId, locationId, items, tenant, { checkStock, lineStockLocationIds });
  const totalCents = cart.grandTotalCents + (content.delivery?.feeCents ?? 0) + sumServiceChargeFees(content.serviceCharges);
  // Each line's unit price is frozen as priced now, so the approved invoice is exactly what was
  // reviewed (a catalogue price change in between doesn't alter it) and the edit form shows it.
  const frozen = cart.items.length === items.length ? items.map((item, index) => ({ ...item, unitPriceCents: cart.items[index]!.unitPriceCents })) : items;
  return { payload: { ...content, items: frozen, locationId }, locationId, totalCents, lines: cart.items };
}

/** Today (in the business's own timezone) plus `days`, as YYYY-MM-DD. */
function dueDateIn(timezone: string, days: number): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const [year, month, day] = today.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Validates payment terms and works out the due date. Cash before delivery is the full total, by a
 * payment method that's switched on, with its reference when the method needs one; it's due today. */
async function resolvePaymentTerms(
  tx: Prisma.TransactionClient,
  tenantId: string,
  terms: OrderPaymentTermsInput,
  totalCents: number,
): Promise<{ stored: StoredPaymentTerms; dueDate: string }> {
  const { timezone } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
  if (terms.kind === "pay_later") return { stored: { kind: "pay_later", days: terms.days }, dueDate: dueDateIn(timezone, terms.days) };
  const method = await tx.paymentMethod.findUnique({ where: { id: terms.paymentMethodId } });
  if (!method || method.tenantId !== tenantId) throw new NotFoundError("Payment method not found");
  if (!method.isActive) throw new HttpError(400, `"${method.name}" is switched off — choose another payment method`);
  if (method.requiresReference && !terms.reference?.trim()) throw new HttpError(400, `${method.name} needs its reference`);
  if (totalCents <= 0) throw new HttpError(400, "There's nothing to pay on this order");
  return {
    stored: {
      kind: "cash_before_delivery",
      paymentMethodId: method.id,
      paymentMethodName: method.name,
      reference: terms.reference?.trim() || null,
      amountCents: totalCents,
      mpesaVerifications: null,
    },
    dueDate: dueDateIn(timezone, 0),
  };
}

function storedTermsOf(row: { payload: Prisma.JsonValue }): StoredPaymentTerms | null {
  return ((row.payload as unknown as Partial<OrderRequestPayload>)?.paymentTerms as StoredPaymentTerms | undefined) ?? null;
}

/** Custom profile "customerPaymentTerms": a customer with default terms is always ordered on exactly
 * those (0 = cash before delivery, else pay within that many days); nobody changes them on the order. */
async function requireCustomerPaymentTerms(
  tx: Prisma.TransactionClient,
  tenantId: string,
  customerId: string,
  terms: { kind: string; days?: number },
  /** Editing: payment can't be taken on an edit, so a cash-before-delivery customer's older pay-later order stays editable. */
  editing = false,
): Promise<void> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  if (!hasProfileFeature(tenant?.customProfiles, "customerPaymentTerms")) return;
  const customer = await tx.customer.findUnique({ where: { id: customerId }, select: { name: true, paymentTermsDays: true } });
  const days = customer?.paymentTermsDays ?? null;
  if (days === null || (editing && days === 0)) return;
  const matches = days === 0 ? terms.kind === "cash_before_delivery" : terms.kind === "pay_later" && terms.days === days;
  if (!matches) {
    throw new HttpError(
      409,
      `${customer?.name ?? "This customer"}'s payment terms are ${days === 0 ? "cash before delivery" : `${days} days`}. Orders for them always use these terms (they are changed on the customer).`,
    );
  }
}

/** What these customers owe on their unpaid invoices ("B/C"), leaving out one invoice when given. */
async function customersOweCents(tx: Prisma.TransactionClient, customerIds: string[], exceptSaleId: string | null = null): Promise<Map<string, number>> {
  if (customerIds.length === 0) return new Map();
  const rows = await tx.sale.groupBy({
    by: ["customerId"],
    where: {
      customerId: { in: [...new Set(customerIds)] },
      invoiceNumber: { not: null },
      paymentStatus: { notIn: ["paid", "cancelled"] },
      ...(exceptSaleId ? { id: { not: exceptSaleId } } : {}),
    },
    _sum: { balanceDueCents: true },
  });
  return new Map(rows.map((row) => [row.customerId ?? "", row._sum.balanceDueCents ?? 0]));
}

/** A rejected order's M-Pesa code goes back to being unused (the customer is refunded outside the books). */
async function releaseMpesaCodes(tx: Prisma.TransactionClient, tenantId: string, requestId: string): Promise<void> {
  await tx.mpesaPayment.updateMany({
    where: { tenantId, claimedSaleId: `sale_${requestId}` },
    data: { claimedSaleId: null, claimedAt: null, claimKey: null, reservedAt: null, claimedByEmployeeId: null },
  });
}

function eventJson(actor: Actor, action: string, note: string | null, now: Date): string {
  const event: OrderEvent = { at: now.toISOString(), by: actor.id, byName: actor.name, action, note };
  return JSON.stringify([event]);
}

/** Moves a request from one step to the next — only if it's still at `from` — appending the audit
 * event in the same statement. Tells the loser of a race what actually happened. */
async function advance(
  tx: Prisma.TransactionClient,
  tenantId: string,
  id: string,
  from: OrderRequestStatus,
  to: OrderRequestStatus,
  actor: Actor,
  now: Date,
  extra: Prisma.Sql,
  note: string | null = null,
  action: string = to,
): Promise<void> {
  const count = await tx.$executeRaw`
    UPDATE "order_requests"
       SET "status" = ${to}, "updatedAt" = ${now}, "events" = "events" || ${eventJson(actor, action, note, now)}::jsonb ${extra}
     WHERE "id" = ${id} AND "tenantId" = ${tenantId} AND "status" = ${from}`;
  if (count !== 1) await throwNotAt(tx, id, from);
}

async function throwNotAt(tx: Prisma.TransactionClient, id: string, expected: OrderRequestStatus): Promise<never> {
  const current = await tx.orderRequest.findUnique({ where: { id }, select: { status: true } });
  if (!current) throw new NotFoundError("Order request not found");
  throw new HttpError(409, `This order request is ${current.status} now, not ${expected}. Refresh to see the latest.`);
}

async function requireRow(tx: Prisma.TransactionClient, tenantId: string, id: string): Promise<OrderRequestRow> {
  const row = await tx.orderRequest.findUnique({ where: { id } });
  if (!row || row.tenantId !== tenantId) throw new NotFoundError("Order request not found");
  return row;
}

async function nextRequestNumber(tx: Prisma.TransactionClient, tenantId: string): Promise<string> {
  const counter = await tx.mobileDocumentCounter.upsert({
    where: { tenantId_prefix: { tenantId, prefix: "ORQ" } },
    create: { tenantId, prefix: "ORQ", nextNumber: 2 },
    update: { nextNumber: { increment: 1 } },
  });
  return `ORQ-${String(counter.nextNumber - 1).padStart(4, "0")}`;
}

/** Active employees allowed to act on an order (for notifications), from their live roles. */
async function employeesWho(tx: Prisma.TransactionClient, tenantId: string, allowed: (actor: Actor) => boolean): Promise<string[]> {
  const employees = await tx.employee.findMany({ where: { tenantId, status: "active" } });
  const roles = await tx.role.findMany({ where: { tenantId } });
  const roleById = new Map(roles.map((role) => [role.id, role]));
  return employees
    .map((employee) => {
      const role = employee.roleId ? roleById.get(employee.roleId) : undefined;
      const actor: Actor = {
        id: employee.id,
        name: fullName(employee),
        branchId: employee.branchId,
        isSuperAdmin: role?.isSuperAdmin ?? false,
        permissions: rolePermissions(role?.permissionsJson, role?.roleName),
        mobileDeviceSequence: employee.mobileDeviceSequence,
        roleName: role?.roleName.trim().toLowerCase() ?? "",
      };
      return allowed(actor) ? actor.id : null;
    })
    .filter((id): id is string => id !== null);
}

/** Active employees whose live role grants module.action (Super Admins always) — e.g. who to notify. */
/** Every active Super Admin — the people "notify the admin" means. */
export async function superAdminEmployees(tx: Prisma.TransactionClient, tenantId: string): Promise<string[]> {
  return employeesWho(tx, tenantId, (who) => who.isSuperAdmin);
}

/** Every active Super Admin and Manager: who hears that an order was delivered or completed, and who
 * is reminded when a delivered one isn't completed. */
async function managersAndAdmins(tx: Prisma.TransactionClient, tenantId: string): Promise<string[]> {
  // A Manager oversees every order (see visibleTo), so hears about all of them too.
  return employeesWho(tx, tenantId, (who) => who.isSuperAdmin || (who.roleName === "manager" && can(who, "order_requests", "view")));
}

export async function employeesAllowed(tx: Prisma.TransactionClient, tenantId: string, module: string, action: string): Promise<string[]> {
  return employeesWho(tx, tenantId, (who) => who.isSuperAdmin || (who.permissions[module]?.includes(action) ?? false));
}

type Notice = { employeeIds: string[]; title: string; body: string; id: string; view?: "delivery-note" };

/** Keep the title short for phone notification headers. Put the stage first on the wider
 * message line, followed by the customer details, so long names cannot hide the order stage.
 * Stage colours match the order cards in the apps.
 */
const NOTIFICATION_STAGE = {
  newRequest: { color: "🟠", label: "NEW ORDER" },
  approved: { color: "🟢", label: "ORDER APPROVED" },
  toRelease: { color: "🟡", label: "READY TO DISPATCH" },
  rejected: { color: "🔴", label: "ORDER REJECTED" },
  dispatched: { color: "🔵", label: "ORDER DISPATCHED" },
  delivered: { color: "🟣", label: "ORDER DELIVERED" },
  completed: { color: "✅", label: "ORDER COMPLETED" },
  reminder: { color: "⏰", label: "NOT COMPLETED YET" },
  cancelled: { color: "⚫", label: "ORDER CANCELLED" },
} as const;

function notificationText(stage: keyof typeof NOTIFICATION_STAGE, requestNumber: string, details: string): Pick<Notice, "title" | "body"> {
  const { color, label } = NOTIFICATION_STAGE[stage];
  return { title: `${color} ${requestNumber}`, body: `${label} · ${details}` };
}

/**
 * Who follows an order through every stage (approved/rejected, released, delivered, completed): the
 * person who placed it, and the people at its storefront who place orders there without approving
 * them — its cashiers, who deal with the customer most. Approvers get their own notices; `except`
 * (whoever just acted, and anyone already notified) is left out.
 */
async function followersOf(tx: Prisma.TransactionClient, tenantId: string, row: OrderRequestRow, except: Array<string | null>): Promise<string[]> {
  // Custom profile feature "ownRecordsOnly": each salesperson follows only the orders they placed, never
  // their colleagues' at the same storefront.
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  if (hasProfileFeature(tenant?.customProfiles, "ownRecordsOnly")) return [row.requestedById].filter((id) => !except.includes(id));
  const counter = await employeesWho(
    tx,
    tenantId,
    (who) => who.branchId === row.locationId && can(who, "order_requests", "create") && !can(who, "order_requests", "approve"),
  );
  return [...new Set([row.requestedById, ...counter])].filter((id) => !except.includes(id));
}

function send(tenantId: string, notices: Notice[]): void {
  for (const notice of notices) {
    notifyEmployees(tenantId, notice.employeeIds, {
      title: notice.title,
      body: notice.body,
      tag: `order-request-${notice.id}`,
      url: `/?tab=order-requests&order=${encodeURIComponent(notice.id)}${notice.view === "delivery-note" ? "&view=delivery-note" : ""}`,
    });
  }
}

/** Every payment on the order's invoice, wherever it was recorded (phone, desktop, at approval), as
 * history entries: read from the invoice each time, so a payment after completion shows up too. */
async function paymentEvents(tx: Prisma.TransactionClient, tenantId: string, payments: unknown): Promise<OrderEvent[]> {
  type Entry = { amountCents?: number; paymentMethodName?: string; reference?: string | null; receivedBy?: string; receivedByName?: string; receivedAt?: string };
  const entries = (Array.isArray(payments) ? (payments as Entry[]) : []).filter((entry) => typeof entry?.receivedAt === "string" && (entry.amountCents ?? 0) > 0);
  const events: OrderEvent[] = [];
  for (const entry of entries) {
    const note = [await money(tx, tenantId, entry.amountCents ?? 0), entry.paymentMethodName, entry.reference].filter(Boolean).join(" · ");
    // A payment taken with the order and recorded at approval carries the placeholder "System" name.
    const byName = /^system/i.test(entry.receivedByName?.trim() ?? "") ? "" : (entry.receivedByName ?? "");
    events.push({ at: entry.receivedAt!, by: entry.receivedBy ?? "", byName, action: "payment", note });
  }
  return events;
}

async function money(tx: Prisma.TransactionClient, tenantId: string, cents: number): Promise<string> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { currency: true } });
  return `${tenant?.currency ?? "KES"} ${(cents / 100).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;
}

async function customerName(tx: Prisma.TransactionClient, customerId: string): Promise<string> {
  return (await tx.customer.findUnique({ where: { id: customerId }, select: { name: true } }))?.name ?? "a customer";
}

// ---------------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------------

export async function createOrderRequest(tenantId: string, employeeId: string, input: unknown): Promise<OrderRequestDetail> {
  const parsed = orderRequestCreateSchema.parse(input);
  const { id: requestId, approveNow, ...content } = parsed;
  const notices: Notice[] = [];

  await withTenantContext(
    tenantId,
    async (tx) => {
      await requireEnabled(tx, tenantId);
      const actor = await loadActor(tx, employeeId);
      requirePermission(actor, "order_requests", "create", "place Customer Order Requests");
      if (approveNow) requirePermission(actor, "order_requests", "approve", "approve Customer Order Requests");

      const existing = await tx.orderRequest.findUnique({ where: { id: requestId } });
      if (existing) {
        if (existing.tenantId !== tenantId) throw new HttpError(409, "Order request id already used");
        return; // a retry of a request that already went through
      }

      await assertMayUseCustomer(tx, tenantId, recordsViewer(actor), content.customerId);
      await applyPlainDocuments(tx, tenantId, content);
      await requireDeliveryDetails(tx, tenantId, content);
      await dropRidersUntilDispatch(tx, tenantId, content);
      const now = new Date();
      const priced = await priceContent(tx, tenantId, actor.branchId, content, false);
      await requireCustomerPaymentTerms(tx, tenantId, content.customerId, content.paymentTerms);
      const terms = await resolvePaymentTerms(tx, tenantId, content.paymentTerms, priced.totalCents);
      let paymentTerms = terms.stored;
      // Custom profile "creditLimitEnforced": an order on credit may not take the customer over their limit.
      if (paymentTerms.kind !== "cash_before_delivery") await assertWithinCreditLimit(tx, tenantId, content.customerId, priced.totalCents);
      if (paymentTerms.kind === "cash_before_delivery") {
        // Locks a verified M-Pesa code to this order's future document now (its sale id is fixed), so
        // no other sale can use it while the order waits; strict tills require it verified.
        const mpesaVerifications = await buildSaleVerifications(tx, {
          tenantId,
          locationId: priced.locationId,
          saleId: `sale_${requestId}`,
          claimKey: content.paymentTerms.kind === "cash_before_delivery" ? content.paymentTerms.mpesaClaimKey : null,
          entries: [{ paymentMethodId: paymentTerms.paymentMethodId, reference: paymentTerms.reference }],
          existing: null,
          enforce: true,
        });
        // A code verified for an earlier total (items added since) must not pay for a bigger order.
        for (const record of Object.values((mpesaVerifications ?? {}) as Record<string, { status: string; amountCents: number | null }>)) {
          if (record.status === "verified" && record.amountCents !== null && record.amountCents !== Math.round(priced.totalCents / 100) * 100) {
            throw new HttpError(
              400,
              `The M-Pesa payment was ${await money(tx, tenantId, record.amountCents)} but the order total is ${await money(tx, tenantId, priced.totalCents)}. Cash before delivery is the full amount.`,
            );
          }
        }
        paymentTerms = { ...paymentTerms, mpesaVerifications: mpesaVerifications as Record<string, unknown> | null };
      }
      const requestNumber = await nextRequestNumber(tx, tenantId);
      const stored: OrderRequestPayload = { ...priced.payload, dueDate: terms.dueDate, paymentTerms };
      const payload = stored as unknown as Prisma.InputJsonValue;
      await tx.orderRequest.create({
        data: {
          id: requestId,
          tenantId,
          requestNumber,
          status: "pending",
          locationId: priced.locationId,
          stockSource: content.stockSource,
          customerId: content.customerId,
          payload,
          originalPayload: payload,
          totalCents: priced.totalCents,
          requestedById: actor.id,
          requestedAt: now,
          events: JSON.parse(eventJson(actor, "requested", null, now)) as Prisma.InputJsonValue,
        },
      });

      if (approveNow) {
        await approveInTx(tx, tenantId, actor, requestId, now);
        notices.push(...(await approvalNotices(tx, tenantId, requestId)));
      } else {
        const approvers = (await employeesWho(tx, tenantId, (who) => can(who, "order_requests", "approve"))).filter((id) => id !== actor.id);
        notices.push({
          employeeIds: approvers,
          id: requestId,
          ...notificationText("newRequest", requestNumber, `${await customerName(tx, content.customerId)} · ${await money(tx, tenantId, priced.totalCents)} · by ${actor.name} · Tap to approve`),
        });
      }
    },
    { timeoutMs: 20_000 },
  );

  send(tenantId, notices);
  return getOrderRequest(tenantId, employeeId, requestId);
}

/** Changes a request still waiting for approval: its approvers, anyone with order_requests "edit", or
 * the person who placed it. Re-validated and re-priced; the original stays for comparison. */
export async function updateOrderRequest(tenantId: string, employeeId: string, id: string, input: unknown): Promise<OrderRequestDetail> {
  const content = orderRequestUpdateSchema.parse(input);
  await withTenantContext(
    tenantId,
    async (tx) => {
      await requireEnabled(tx, tenantId);
      const actor = await loadActor(tx, employeeId);
      const row = await requireRow(tx, tenantId, id);
      const mayEdit =
        can(actor, "order_requests", "approve") ||
        can(actor, "order_requests", "edit") ||
        (row.requestedById === actor.id && can(actor, "order_requests", "create"));
      if (!mayEdit) throw new HttpError(403, "You don't have permission to change this order request");
      if (row.status !== "pending") await throwNotAt(tx, id, "pending");
      await assertMayUseCustomer(tx, tenantId, recordsViewer(actor), content.customerId);
      await applyPlainDocuments(tx, tenantId, content);
      await requireDeliveryDetails(tx, tenantId, content);
      await dropRidersUntilDispatch(tx, tenantId, content);

      const requester = await tx.employee.findUniqueOrThrow({ where: { id: row.requestedById }, select: { branchId: true } });
      const priced = await priceContent(tx, tenantId, requester.branchId, { ...content, locationId: content.locationId ?? row.locationId }, false);
      const current = storedTermsOf(row);
      let paymentTerms: StoredPaymentTerms;
      let dueDate: string;
      if (current?.kind === "cash_before_delivery") {
        // Already paid: the payment stays exactly as taken, so the total must too.
        if (priced.totalCents !== current.amountCents) {
          throw new HttpError(
            409,
            `This order was paid ${await money(tx, tenantId, current.amountCents)} before delivery, so its total must stay ${await money(tx, tenantId, current.amountCents)} (it would be ${await money(tx, tenantId, priced.totalCents)}). Reject it (the customer is refunded) and place it again instead.`,
          );
        }
        paymentTerms = current;
        dueDate = (row.payload as unknown as OrderRequestPayload).dueDate;
      } else {
        if (content.paymentTerms.kind === "cash_before_delivery") {
          throw new HttpError(400, "Payment is taken when an order is placed. To take payment now, place a new order request.");
        }
        await requireCustomerPaymentTerms(tx, tenantId, content.customerId, content.paymentTerms, true);
        const terms = await resolvePaymentTerms(tx, tenantId, content.paymentTerms, priced.totalCents);
        paymentTerms = terms.stored;
        dueDate = terms.dueDate;
        await assertWithinCreditLimit(tx, tenantId, content.customerId, priced.totalCents, {
          exceptOrderRequestId: id,
          previousCents: row.customerId === content.customerId ? row.totalCents : 0,
        });
      }
      const stored: OrderRequestPayload = { ...priced.payload, dueDate, paymentTerms };
      const now = new Date();
      await advance(
        tx,
        tenantId,
        id,
        "pending",
        "pending",
        actor,
        now,
        Prisma.sql`, "payload" = ${JSON.stringify(stored)}::jsonb, "locationId" = ${priced.locationId}, "stockSource" = ${content.stockSource},
                   "customerId" = ${content.customerId}, "totalCents" = ${priced.totalCents}, "editedById" = ${actor.id}, "editedAt" = ${now}`,
        null,
        "edited",
      );
    },
    { timeoutMs: 20_000 },
  );
  return getOrderRequest(tenantId, employeeId, id);
}

/** Approval proper, inside the caller's transaction: claim the request, then create its invoice
 * (deducting stock) as the person who placed it. Any failure — short stock above all — throws and
 * undoes the claim with it. */
async function approveInTx(tx: Prisma.TransactionClient, tenantId: string, actor: Actor, id: string, now: Date): Promise<void> {
  const row = await requireRow(tx, tenantId, id);
  if (row.status !== "pending") await throwNotAt(tx, id, "pending");
  const saleId = `sale_${row.id}`;
  // The invoice is created now; its stock is taken when the goods are dispatched (releaseStep).
  await advance(tx, tenantId, id, "pending", "approved", actor, now, Prisma.sql`, "decidedById" = ${actor.id}, "decidedAt" = ${now}, "saleId" = ${saleId}, "stockDeducted" = false`);

  const { paymentTerms, ...content } = row.payload as unknown as OrderRequestPayload;
  const paid = paymentTerms?.kind === "cash_before_delivery" ? paymentTerms : null;
  const invoice = mobileInvoiceSchema.parse({
    ...content,
    id: row.id,
    // Cash before delivery: the payment taken when the order was placed goes on the document now.
    initialPayment: paid ? { paymentMethodId: paid.paymentMethodId, amountCents: paid.amountCents, reference: paid.reference ?? undefined } : null,
  });
  const result = await createInvoiceInTx(tx, tenantId, row.requestedById, invoice, { ...(paid ? { mpesaVerifications: paid.mpesaVerifications } : {}), deferStock: true });
  if (!result.created || result.id !== saleId) {
    throw new HttpError(409, "An invoice for this order request already exists. Refresh to see the latest.");
  }
  const sale = await tx.sale.findUniqueOrThrow({ where: { id: saleId }, select: { locationId: true, balanceDueCents: true } });
  if (paid && sale.balanceDueCents !== 0) {
    throw new HttpError(409, "This order's total no longer matches what the customer paid before delivery. Refresh and check the order.");
  }
  // "B/C before / after delivery", frozen now: what they owed on other invoices, and with this one.
  const owedBefore = (await customersOweCents(tx, [row.customerId], saleId)).get(row.customerId) ?? 0;
  await tx.orderRequest.update({ where: { id }, data: { balanceBeforeCents: owedBefore, balanceAfterCents: owedBefore + sale.balanceDueCents } });
  if (sale.locationId !== row.locationId) {
    throw new HttpError(409, "The storefront of the person who placed this request has changed since. Edit the request to confirm its storefront, then approve.");
  }
}

async function approvalNotices(tx: Prisma.TransactionClient, tenantId: string, id: string): Promise<Notice[]> {
  const row = await requireRow(tx, tenantId, id);
  const sale = row.saleId ? await tx.sale.findUnique({ where: { id: row.saleId }, select: { invoiceNumber: true } }) : null;
  const stockLocationId = await stockLocationOf(tx, tenantId, row);
  const location = stockLocationId ? await tx.location.findUnique({ where: { id: stockLocationId }, select: { locationName: true, displayName: true } }) : null;
  const fulfilers = await employeesWho(tx, tenantId, (who) => can(who, "order_fulfilment", "edit") && inFulfilmentScope(who, stockLocationId));
  const name = await customerName(tx, row.customerId);
  return [
    {
      employeeIds: await followersOf(tx, tenantId, row, [row.decidedById]),
      id,
      ...notificationText("approved", row.requestNumber, `${name}${sale?.invoiceNumber ? ` · ${sale.invoiceNumber}` : ""} · waiting to be dispatched`),
    },
    {
      employeeIds: fulfilers.filter((who) => who !== row.decidedById),
      id,
      ...notificationText("toRelease", row.requestNumber, `${name} · from ${location?.displayName || location?.locationName || "stock"} · Tap to release`),
    },
  ];
}

async function approveStep(tenantId: string, employeeId: string, id: string): Promise<OrderRequestDetail> {
  let notices: Notice[] = [];
  await withTenantContext(
    tenantId,
    async (tx) => {
      await requireEnabled(tx, tenantId);
      const actor = await loadActor(tx, employeeId);
      requirePermission(actor, "order_requests", "approve", "approve Customer Order Requests");
      await approveInTx(tx, tenantId, actor, id, new Date());
      notices = await approvalNotices(tx, tenantId, id);
    },
    { timeoutMs: 20_000 },
  );
  send(tenantId, notices);
  return getOrderRequest(tenantId, employeeId, id);
}

export async function rejectOrderRequest(tenantId: string, employeeId: string, id: string, input: unknown): Promise<OrderRequestDetail> {
  const { reason } = orderRequestRejectSchema.parse(input);
  let notices: Notice[] = [];
  await withTenantContext(tenantId, async (tx) => {
    await requireEnabled(tx, tenantId);
    const actor = await loadActor(tx, employeeId);
    requirePermission(actor, "order_requests", "approve", "reject Customer Order Requests");
    const row = await requireRow(tx, tenantId, id);
    const now = new Date();
    await advance(tx, tenantId, id, "pending", "rejected", actor, now, Prisma.sql`, "decidedById" = ${actor.id}, "decidedAt" = ${now}, "rejectReason" = ${reason}`, reason);
    await releaseMpesaCodes(tx, tenantId, id);
    notices = [
      {
        employeeIds: await followersOf(tx, tenantId, row, [actor.id]),
        id,
        ...notificationText("rejected", row.requestNumber, `${await customerName(tx, row.customerId)} · ${reason}`),
      },
    ];
  });
  send(tenantId, notices);
  return getOrderRequest(tenantId, employeeId, id);
}

const CANCELLABLE: OrderRequestStatus[] = ["approved", "released", "delivered", "completed"];

/**
 * Cancels an order after approval, at any stage (Order Requests → Approve, with a reason). Its stock
 * goes back where it left from, and the invoice stops being owed:
 *  - nothing paid: the invoice is cancelled, exactly like Cancel Invoice (an invoice_cancellations
 *    row, stock restocked);
 *  - something paid: a full credit note instead (an approved return of every remaining line, valued at
 *    exactly what's left of the invoice) — stock restocked, nothing left owing, and what was paid is
 *    its refund: money out in Close Till and Transactions, net off sales, on every device.
 * One conditional update moves the order (from whichever stage it's at) with its audit event.
 */
export async function cancelOrderRequest(tenantId: string, employeeId: string, id: string, input: unknown): Promise<OrderRequestDetail> {
  const { reason } = orderRequestCancelSchema.parse(input);
  let notices: Notice[] = [];
  await withTenantContext(
    tenantId,
    async (tx) => {
      await requireEnabled(tx, tenantId);
      const actor = await loadActor(tx, employeeId);
      requirePermission(actor, "order_requests", "approve", "cancel Customer Order Requests");
      const row = await requireRow(tx, tenantId, id);
      if (!CANCELLABLE.includes(row.status as OrderRequestStatus)) {
        throw new HttpError(409, row.status === "pending" ? "A pending order is rejected, not cancelled" : `This order request is ${row.status} already`);
      }
      if (!row.saleId) throw new HttpError(409, "This order request has no invoice yet");
      const sale = await tx.sale.findUnique({ where: { id: row.saleId } });
      if (!sale) throw new HttpError(409, "This order's invoice wasn't found");
      if (sale.paymentStatus === "cancelled") throw new HttpError(409, `This order's invoice ${sale.invoiceNumber ?? ""} was already cancelled`);
      const now = new Date();

      const credited = await creditedValueForSale(tx, tenantId, sale.id);
      // Not dispatched yet (approved after 2026-12-03): its stock was never taken, so none goes back.
      const restock = row.stockDeducted;
      if (sale.amountPaidCents > 0 || credited > 0) {
        await creditWholeInvoice(tx, tenantId, actor.id, sale, credited, reason, now, restock);
      } else {
        const cancellationId = `invoice_cancel_${randomUUID()}`;
        if (restock) await restockInvoiceStock(tx, {
          tenantId,
          employeeId: actor.id,
          sale,
          items: sale.items as unknown as Array<{ productId: string; quantity: number; isLocallySourced: boolean; stockLocationId?: string | null }>,
          referenceType: "invoice_cancellation",
          referenceId: cancellationId,
          now,
        });
        await tx.invoiceCancellation.create({
          data: {
            id: cancellationId,
            tenantId,
            deviceId: OWNER_APP_DEVICE_ID,
            saleId: sale.id,
            status: "approved",
            reason,
            notes: `Customer Order Request ${row.requestNumber} cancelled`,
            requestedBy: actor.id,
            requestedAt: now,
            approvedBy: actor.id,
            approvedAt: now,
            localCreatedAt: now,
            localUpdatedAt: now,
          },
        });
        await tx.sale.update({ where: { id: sale.id }, data: { paymentStatus: "cancelled", deviceId: OWNER_APP_DEVICE_ID, localUpdatedAt: now, syncedAt: now } });
      }

      // Its delivery cost (custom profile "deliveryCostAtDispatch"), if still waiting for approval, is
      // rejected: an approved one stays, the money was spent.
      const costExpenseId = (sale.delivery as { costExpenseId?: string } | null)?.costExpenseId;
      if (costExpenseId) {
        await tx.expense.updateMany({
          where: { id: costExpenseId, tenantId, approvalStatus: "pending" },
          data: {
            approvalStatus: "rejected",
            approvalDecidedBy: actor.name,
            approvalDecidedAt: now.toISOString(),
            approvalNote: `Order ${row.requestNumber} cancelled: ${reason}`,
            deviceId: OWNER_APP_DEVICE_ID,
            localUpdatedAt: now,
            syncedAt: now,
          },
        });
      }

      const count = await tx.$executeRaw`
        UPDATE "order_requests"
           SET "status" = 'cancelled', "updatedAt" = ${now}, "cancelledById" = ${actor.id}, "cancelledAt" = ${now}, "cancelReason" = ${reason},
               "events" = "events" || ${eventJson(actor, "cancelled", reason, now)}::jsonb
         WHERE "id" = ${id} AND "tenantId" = ${tenantId} AND "status" = ${row.status}`;
      if (count !== 1) await throwNotAt(tx, id, row.status as OrderRequestStatus);

      const paid = sale.amountPaidCents > 0 ? ` · ${await money(tx, tenantId, sale.amountPaidCents)} refunded` : "";
      const followers = await followersOf(tx, tenantId, row, [actor.id]);
      const approvers = (await employeesWho(tx, tenantId, (who) => can(who, "order_requests", "approve"))).filter((who) => who !== actor.id && !followers.includes(who));
      notices = [
        {
          employeeIds: [...followers, ...approvers],
          id,
          ...notificationText("cancelled", row.requestNumber, `${await customerName(tx, row.customerId)} · ${reason}${paid} · by ${actor.name}`),
        },
      ];
    },
    { timeoutMs: 30_000 },
  );
  send(tenantId, notices);
  return getOrderRequest(tenantId, employeeId, id);
}

/** A full credit note on a (partly) paid invoice: every line not yet returned, valued so the credit
 * equals exactly what's left of the invoice — so nothing stays owed and the refund is precisely what
 * was paid (lib/credit-note.ts splitCredit). */
async function creditWholeInvoice(
  tx: Prisma.TransactionClient,
  tenantId: string,
  employeeId: string,
  sale: { id: string; grandTotalCents: number; items: Prisma.JsonValue },
  creditedCents: number,
  reason: string,
  now: Date,
  /** False when the order's stock was never taken (cancelled before dispatch). */
  restock = true,
): Promise<void> {
  type SaleLine = { id: string; productId: string; quantity: number; unitPriceCents: number; lineTotalCents: number };
  const lines = (Array.isArray(sale.items) ? sale.items : []) as unknown as SaleLine[];
  const approved = await tx.saleReturn.findMany({ where: { tenantId, saleId: sale.id, status: "approved" }, select: { items: true } });
  const returned = new Map<string, number>();
  for (const ret of approved) {
    for (const item of (Array.isArray(ret.items) ? ret.items : []) as unknown as Array<{ saleItemId: string; quantity: number }>) {
      returned.set(item.saleItemId, (returned.get(item.saleItemId) ?? 0) + item.quantity);
    }
  }
  const remaining = lines
    .map((line) => ({ line, quantity: line.quantity - (returned.get(line.id) ?? 0) }))
    .filter((entry) => entry.quantity > 0);
  const targetCents = Math.max(0, sale.grandTotalCents - creditedCents);
  if (remaining.length === 0 || targetCents === 0) return;

  const raw = remaining.map(({ line, quantity }) => Math.round((line.lineTotalCents * quantity) / line.quantity));
  const rawTotal = raw.reduce((sum, value) => sum + value, 0);
  const values = raw.map((value) => (rawTotal > 0 ? Math.round((value * targetCents) / rawTotal) : 0));
  values[values.length - 1] = targetCents - values.slice(0, -1).reduce((sum, value) => sum + value, 0);

  const returnLines = remaining.map(({ line, quantity }, index) => ({
    id: `sale_return_item_${randomUUID()}`,
    saleItemId: line.id,
    productId: line.productId,
    quantity,
    unitPriceCents: line.unitPriceCents,
    lineTotalCents: values[index]!,
    createdAt: now.toISOString(),
  }));
  const returnId = `sale_return_${randomUUID()}`;
  await tx.saleReturn.create({
    data: {
      id: returnId,
      tenantId,
      deviceId: OWNER_APP_DEVICE_ID,
      saleId: sale.id,
      status: "approved",
      reason,
      notes: "Customer Order Request cancelled",
      requestedBy: employeeId,
      requestedAt: now,
      approvedBy: employeeId,
      approvedAt: now,
      items: returnLines,
      localCreatedAt: now,
      localUpdatedAt: now,
    },
  });
  if (restock) await restockReturn(tx, tenantId, employeeId, returnId, sale.id, returnLines, now);
  await settleCreditNote(tx, { tenantId, employeeId, returnId, saleId: sale.id, now });
}

/** A rejected order the customer paid before delivery: the money has been handed back. That money
 * was never booked (it becomes the invoice's payment only at approval), so this is the record of the
 * refund itself, once — not a money-out entry. */
export async function markOrderRefunded(tenantId: string, employeeId: string, id: string, input: unknown): Promise<OrderRequestDetail> {
  const { reference } = orderRequestRefundSchema.parse(input ?? {});
  await withTenantContext(tenantId, async (tx) => {
    await requireEnabled(tx, tenantId);
    const actor = await loadActor(tx, employeeId);
    requirePermission(actor, "order_requests", "approve", "record refunds");
    const row = await requireRow(tx, tenantId, id);
    if (row.status !== "rejected" || paidBeforeDelivery(row) === 0) throw new HttpError(409, "Only a rejected order paid before delivery has a refund to record");
    const now = new Date();
    const count = await tx.$executeRaw`
      UPDATE "order_requests"
         SET "refundedAt" = ${now}, "refundedById" = ${actor.id}, "refundReference" = ${reference || null}, "updatedAt" = ${now},
             "events" = "events" || ${eventJson(actor, "refunded", reference || null, now)}::jsonb
       WHERE "id" = ${id} AND "tenantId" = ${tenantId} AND "status" = 'rejected' AND "refundedAt" IS NULL`;
    if (count !== 1) throw new HttpError(409, "This refund has already been recorded");
  });
  return getOrderRequest(tenantId, employeeId, id);
}

/** The approved order's invoice — refused when the order isn't at `step` (said first, as the clearest
 * reason) or its invoice has since been cancelled. */
async function requireLiveSale(tx: Prisma.TransactionClient, row: OrderRequestRow, step: OrderRequestStatus) {
  if (row.status !== step) await throwNotAt(tx, row.id, step);
  if (!row.saleId) throw new HttpError(409, "This order request has no invoice yet");
  const sale = await tx.sale.findUnique({ where: { id: row.saleId } });
  if (!sale) throw new HttpError(409, "This order's invoice wasn't found");
  if (sale.paymentStatus === "cancelled") throw new HttpError(409, `This order's invoice ${sale.invoiceNumber ?? ""} was cancelled`.replace("  ", " "));
  return sale;
}

async function requireFulfiler(tx: Prisma.TransactionClient, tenantId: string, actor: Actor, row: OrderRequestRow, what: string): Promise<void> {
  requirePermission(actor, "order_fulfilment", "edit", what);
  const stockLocationId = await stockLocationOf(tx, tenantId, row);
  if (!inFulfilmentScope(actor, stockLocationId)) throw new HttpError(403, "This order's stock leaves from another location");
}

/** The stock location releases the goods and attaches the delivery note. An order placed with
 * delivery details keeps its delivery note number (and fee); these details complete or correct it. */
async function releaseStep(tenantId: string, employeeId: string, id: string, input: unknown): Promise<OrderRequestDetail> {
  const delivery = orderRequestReleaseSchema.parse(input);
  let notices: Notice[] = [];
  const pendingCostExpenseIds: string[] = [];
  await withTenantContext(
    tenantId,
    async (tx) => {
      await requireEnabled(tx, tenantId);
      const actor = await loadActor(tx, employeeId);
      const row = await requireRow(tx, tenantId, id);
      await requireFulfiler(tx, tenantId, actor, row, "release orders");
      const sale = await requireLiveSale(tx, row, "approved");
      const now = new Date();
      await advance(tx, tenantId, id, "approved", "released", actor, now, Prisma.sql`, "releasedById" = ${actor.id}, "releasedAt" = ${now}, "stockDeducted" = true`);
      // The goods leave now: take their stock (orders approved before 2026-12-03 already took it).
      if (!row.stockDeducted) await deductSaleStock(tx, { tenantId, employeeId: actor.id, sale, now });

      let deliveryJson: Prisma.InputJsonValue;
      const current = sale.delivery as Record<string, unknown> | null;
      // Other riders: never the main one twice, each an active rider of this business.
      const otherRiderIds = [...new Set(delivery.otherRiderIds)].filter((riderId) => riderId !== delivery.riderId);
      // The delivery note's Logistic Details, only the parts given.
      const logistics = filledLogistics(delivery.logistics);
      if (!delivery.riderId && (await ridersAtDispatch(tx, tenantId))) throw new HttpError(400, "Pick the rider taking this order");
      if (otherRiderIds.length > 0) {
        if (!delivery.riderId) throw new HttpError(400, "Pick the main rider first");
        const found = await tx.rider.count({ where: { id: { in: otherRiderIds }, tenantId, status: "active" } });
        if (found !== otherRiderIds.length) throw new NotFoundError("A selected rider was not found");
      }
      if (current) {
        if (delivery.riderId) {
          const rider = await tx.rider.findUnique({ where: { id: delivery.riderId } });
          if (!rider || rider.tenantId !== tenantId || rider.status !== "active") throw new NotFoundError("Selected rider was not found");
        }
        // Logistic Details given at dispatch replace the ones entered with the order (all cleared = none).
        const { logistics: placedLogistics, ...rest } = current as Record<string, unknown> & { logistics?: unknown };
        const keptLogistics = delivery.logistics !== undefined ? logistics : (placedLogistics ?? null);
        deliveryJson = {
          ...rest,
          riderId: delivery.riderId ?? null,
          otherRiderIds,
          ...(keptLogistics ? { logistics: keptLogistics } : {}),
          recipientName: delivery.recipientName,
          country: delivery.country,
          town: delivery.town,
          physicalAddress: delivery.physicalAddress,
          notes: delivery.notes,
          updatedAt: now.toISOString(),
        } as Prisma.InputJsonValue;
      } else {
        const sequence = await ensureEmployeeMobileSequence(tx, tenantId, actor.id, actor.mobileDeviceSequence);
        const built = await buildDeliveryJson(tx, tenantId, sequence, { ...delivery, feeCents: 0, costCents: 0 }, now);
        deliveryJson = { ...(built.json as Record<string, unknown>), otherRiderIds, ...(logistics ? { logistics } : {}) } as Prisma.InputJsonValue;
      }
      // Custom profile "deliveryCostAtDispatch": the delivery cost is entered now and waits for approval
      // as an expense; the delivery keeps its id so cancelling the order can reject it.
      const costCents = delivery.deliveryCostCents ?? 0;
      if (costCents > 0) {
        const tenantRow = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { customProfiles: true } });
        if (!hasProfileFeature(tenantRow.customProfiles, "deliveryCostAtDispatch")) throw new HttpError(400, "The delivery cost is entered with the order at this business");
        const rider = delivery.riderId ? await tx.rider.findUnique({ where: { id: delivery.riderId }, select: { name: true } }) : null;
        const sequence = await ensureEmployeeMobileSequence(tx, tenantId, actor.id, actor.mobileDeviceSequence);
        const expenseId = await createDeliveryCostExpenseIfNeeded(tx, tenantId, OWNER_APP_DEVICE_ID, sequence, {
          documentNumber: sale.invoiceNumber ?? row.requestNumber,
          customerName: await customerName(tx, row.customerId),
          delivery: { ...delivery, feeCents: 0, costCents } as Parameters<typeof createDeliveryCostExpenseIfNeeded>[4]["delivery"],
          riderName: rider?.name ?? null,
          locationId: sale.locationId,
          paymentMethodId: null,
          now,
          pendingFor: actor.id,
        });
        if (expenseId) {
          deliveryJson = { ...(deliveryJson as Record<string, unknown>), costCents, costExpenseId: expenseId } as Prisma.InputJsonValue;
          pendingCostExpenseIds.push(expenseId);
        }
      }
      // syncedAt set explicitly so desktops pull the change — see mobile-sales-service.ts.
      await tx.sale.update({ where: { id: sale.id }, data: { delivery: deliveryJson, deviceId: OWNER_APP_DEVICE_ID, localUpdatedAt: now, syncedAt: now } });

      const noteNumber = (deliveryJson as { deliveryNoteNumber?: string }).deliveryNoteNumber ?? "";
      const approvers = await employeesWho(tx, tenantId, (who) => can(who, "order_requests", "approve"));
      notices = [
        {
          employeeIds: approvers.filter((who) => who !== actor.id),
          id,
          view: "delivery-note",
          ...notificationText("dispatched", row.requestNumber, `${await customerName(tx, row.customerId)} · delivery note ${noteNumber} · by ${actor.name}`),
        },
        {
          employeeIds: await followersOf(tx, tenantId, row, [actor.id, ...approvers]),
          id,
          ...notificationText("dispatched", row.requestNumber, `${await customerName(tx, row.customerId)} · on its way · delivery note ${noteNumber}`),
        },
      ];
    },
    { timeoutMs: 20_000 },
  );
  send(tenantId, notices);
  notifyPendingExpenses(tenantId, pendingCostExpenseIds);
  return getOrderRequest(tenantId, employeeId, id);
}

async function deliverStep(tenantId: string, employeeId: string, id: string): Promise<OrderRequestDetail> {
  let notices: Notice[] = [];
  await withTenantContext(tenantId, async (tx) => {
    await requireEnabled(tx, tenantId);
    const actor = await loadActor(tx, employeeId);
    const row = await requireRow(tx, tenantId, id);
    // Order Fulfilment → Deliver: someone who placed the order (e.g. the cashier) marks it delivered.
    if (!placedWithDeliver(actor, row)) await requireFulfiler(tx, tenantId, actor, row, "mark orders delivered");
    const sale = await requireLiveSale(tx, row, "released");
    await requireProofIfNeeded(tx, tenantId, row);
    const now = new Date();
    await advance(tx, tenantId, id, "released", "delivered", actor, now, Prisma.sql`, "deliveredById" = ${actor.id}, "deliveredAt" = ${now}`);
    const delivery = { ...((sale.delivery as Record<string, unknown> | null) ?? {}), isDelivered: true, deliveredAt: now.toISOString(), updatedAt: now.toISOString() };
    await tx.sale.update({ where: { id: sale.id }, data: { delivery, deviceId: OWNER_APP_DEVICE_ID, localUpdatedAt: now, syncedAt: now } });
    const approvers = [
      ...new Set([...(await employeesWho(tx, tenantId, (who) => can(who, "order_requests", "approve"))), ...(await managersAndAdmins(tx, tenantId))]),
    ];
    notices = [
      {
        employeeIds: approvers.filter((who) => who !== actor.id),
        id,
        ...notificationText("delivered", row.requestNumber, `${await customerName(tx, row.customerId)} · delivered by ${actor.name}`),
      },
      {
        employeeIds: await followersOf(tx, tenantId, row, [actor.id, ...approvers]),
        id,
        ...notificationText("delivered", row.requestNumber, `${await customerName(tx, row.customerId)} has received the goods`),
      },
    ];
  });
  send(tenantId, notices);
  return getOrderRequest(tenantId, employeeId, id);
}

async function completeStep(tenantId: string, employeeId: string, id: string): Promise<OrderRequestDetail> {
  let notices: Notice[] = [];
  await withTenantContext(tenantId, async (tx) => {
    await requireEnabled(tx, tenantId);
    const actor = await loadActor(tx, employeeId);
    const row = await requireRow(tx, tenantId, id);
    // Order Requests → Complete: someone who placed the order completes it without approving anything else.
    if (!placedWithComplete(actor, row)) requirePermission(actor, "order_requests", "approve", "complete orders");
    await requireLiveSale(tx, row, "delivered");
    await requireProofIfNeeded(tx, tenantId, row);
    const now = new Date();
    await advance(tx, tenantId, id, "delivered", "completed", actor, now, Prisma.sql`, "completedById" = ${actor.id}, "completedAt" = ${now}`);
    const followers = await followersOf(tx, tenantId, row, [actor.id]);
    notices = [
      {
        employeeIds: followers,
        id,
        ...notificationText("completed", row.requestNumber, await customerName(tx, row.customerId)),
      },
      {
        employeeIds: (await managersAndAdmins(tx, tenantId)).filter((who) => who !== actor.id && !followers.includes(who)),
        id,
        ...notificationText("completed", row.requestNumber, `${await customerName(tx, row.customerId)} · completed by ${actor.name}`),
      },
    ];
  });
  send(tenantId, notices);
  return getOrderRequest(tenantId, employeeId, id);
}

// ---------------------------------------------------------------------------------------------------
// A step tapped twice (or retried after a slow connection) finds the order already there: that is
// success, not "This order request is delivered now, not released".
// ---------------------------------------------------------------------------------------------------

async function repeatSafe(tenantId: string, employeeId: string, id: string, target: OrderRequestStatus, step: () => Promise<OrderRequestDetail>): Promise<OrderRequestDetail> {
  try {
    return await step();
  } catch (err) {
    if (!(err instanceof HttpError) || err.status !== 409) throw err;
    const current = await withTenantContext(tenantId, (tx) => tx.orderRequest.findUnique({ where: { id }, select: { status: true } }));
    if (current?.status !== target) throw err;
    return getOrderRequest(tenantId, employeeId, id);
  }
}

export async function approveOrderRequest(tenantId: string, employeeId: string, id: string): Promise<OrderRequestDetail> {
  return repeatSafe(tenantId, employeeId, id, "approved", () => approveStep(tenantId, employeeId, id));
}

export async function releaseOrderRequest(tenantId: string, employeeId: string, id: string, input: unknown): Promise<OrderRequestDetail> {
  return repeatSafe(tenantId, employeeId, id, "released", () => releaseStep(tenantId, employeeId, id, input));
}

export async function deliverOrderRequest(tenantId: string, employeeId: string, id: string): Promise<OrderRequestDetail> {
  return repeatSafe(tenantId, employeeId, id, "delivered", () => deliverStep(tenantId, employeeId, id));
}

export async function completeOrderRequest(tenantId: string, employeeId: string, id: string): Promise<OrderRequestDetail> {
  return repeatSafe(tenantId, employeeId, id, "completed", () => completeStep(tenantId, employeeId, id));
}

// ---------------------------------------------------------------------------------------------------
// Signed delivery note photos (custom profile feature "deliveryProof")
// ---------------------------------------------------------------------------------------------------

/** From dispatch until it's completed, the signed delivery note can be photographed and attached. */
const PROOF_STAGES: OrderRequestStatus[] = ["released", "delivered"];

function proofsOf(row: OrderRequestRow): DeliveryProof[] {
  return Array.isArray(row.deliveryProofs) ? (row.deliveryProofs as unknown as DeliveryProof[]) : [];
}

async function proofRequired(tx: Prisma.TransactionClient, tenantId: string): Promise<boolean> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  return hasProfileFeature(tenant?.customProfiles, "deliveryProof");
}

async function requireProofIfNeeded(tx: Prisma.TransactionClient, tenantId: string, row: OrderRequestRow): Promise<void> {
  if (proofsOf(row).length === 0 && (await proofRequired(tx, tenantId))) {
    throw new HttpError(409, "Attach a photo of the signed delivery note first");
  }
}

/** The stock location (or an approver) attaches a photo of the signed delivery note. */
export async function addDeliveryProof(tenantId: string, employeeId: string, id: string, input: unknown): Promise<OrderRequestDetail> {
  const { image } = z.object({ image: z.string().min(1, "Choose a photo") }).parse(input);
  // Checked before the file is written, then again with the row locked below.
  const before = await withTenantContext(tenantId, async (tx) => {
    await requireEnabled(tx, tenantId);
    const actor = await loadActor(tx, employeeId);
    const row = await requireRow(tx, tenantId, id);
    await requireProofUploader(tx, tenantId, actor, row);
    return actor;
  });
  const stored = await storeDeliveryProof(tenantId, id, image);
  try {
    await withTenantContext(tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM "order_requests" WHERE id = ${id} FOR UPDATE`;
      const row = await requireRow(tx, tenantId, id);
      await requireProofUploader(tx, tenantId, before, row);
      const now = new Date();
      const proof: DeliveryProof = { id: stored.proofId, at: now.toISOString(), by: before.id, byName: before.name, sizeBytes: stored.sizeBytes };
      const events = [...((row.events as unknown as OrderEvent[]) ?? []), { at: now.toISOString(), by: before.id, byName: before.name, action: "proof_added", note: null }];
      await tx.orderRequest.update({
        where: { id },
        data: { deliveryProofs: [...proofsOf(row), proof] as unknown as Prisma.InputJsonValue, events: events as unknown as Prisma.InputJsonValue },
      });
    });
  } catch (err) {
    await deleteDeliveryProof(tenantId, id, stored.proofId);
    throw err;
  }
  return getOrderRequest(tenantId, employeeId, id);
}

/** Removes a photo attached by mistake — before the order is completed. */
export async function removeDeliveryProof(tenantId: string, employeeId: string, id: string, proofId: string): Promise<OrderRequestDetail> {
  await withTenantContext(tenantId, async (tx) => {
    await requireEnabled(tx, tenantId);
    const actor = await loadActor(tx, employeeId);
    await tx.$queryRaw`SELECT id FROM "order_requests" WHERE id = ${id} FOR UPDATE`;
    const row = await requireRow(tx, tenantId, id);
    await requireProofUploader(tx, tenantId, actor, row);
    const proofs = proofsOf(row);
    if (!proofs.some((proof) => proof.id === proofId)) throw new NotFoundError("Photo not found");
    const now = new Date();
    const events = [...((row.events as unknown as OrderEvent[]) ?? []), { at: now.toISOString(), by: actor.id, byName: actor.name, action: "proof_removed", note: null }];
    await tx.orderRequest.update({
      where: { id },
      data: { deliveryProofs: proofs.filter((proof) => proof.id !== proofId) as unknown as Prisma.InputJsonValue, events: events as unknown as Prisma.InputJsonValue },
    });
  });
  await deleteDeliveryProof(tenantId, id, proofId);
  return getOrderRequest(tenantId, employeeId, id);
}

/** The photo itself, for anyone who may see the order. */
export async function deliveryProofImage(tenantId: string, employeeId: string, id: string, proofId: string): Promise<Buffer> {
  const order = await getOrderRequest(tenantId, employeeId, id);
  if (!order.deliveryProofs.some((proof) => proof.id === proofId)) throw new NotFoundError("Photo not found");
  return readDeliveryProof(tenantId, id, proofId);
}

async function requireProofUploader(tx: Prisma.TransactionClient, tenantId: string, actor: Actor, row: OrderRequestRow): Promise<void> {
  if (!PROOF_STAGES.includes(row.status as OrderRequestStatus)) {
    throw new HttpError(409, "Photos of the signed delivery note can only be attached after dispatch and before the order is completed");
  }
  if (can(actor, "order_requests", "approve") || placedWithDeliver(actor, row)) return;
  await requireFulfiler(tx, tenantId, actor, row, "attach the signed delivery note");
}

// ---------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------

/** What the signed-in employee may do with an order right now — the apps show exactly these buttons. */
export type OrderRequestActions = {
  edit: boolean;
  approve: boolean;
  reject: boolean;
  release: boolean;
  deliver: boolean;
  complete: boolean;
  /** After approval, at any stage: cancel the order (cancelOrderRequest). */
  cancel: boolean;
  /** A rejected order paid before delivery, not yet refunded: record the refund. */
  markRefunded: boolean;
  /** Dispatched, not yet completed: attach (or remove) photos of the signed delivery note. */
  attachProof: boolean;
};

export type OrderRequestListItem = {
  /** Saved deadline and live invoice state for payment countdowns. */
  dueDate?: string | null;
  invoicePaymentStatus?: string | null;
  id: string;
  requestNumber: string;
  status: OrderRequestStatus;
  customerId: string;
  customerName: string;
  locationId: string;
  locationName: string;
  stockSource: "storefront" | "main_store";
  stockLocationId: string | null;
  stockLocationName: string;
  totalCents: number;
  requestedById: string;
  requestedByName: string;
  requestedAt: string;
  edited: boolean;
  decidedByName: string | null;
  decidedAt: string | null;
  rejectReason: string | null;
  saleId: string | null;
  invoiceNumber: string | null;
  deliveryNoteNumber: string | null;
  releasedAt: string | null;
  deliveredAt: string | null;
  completedAt: string | null;
  invoiceCancelled: boolean;
  /** How the customer pays: in full before delivery (method, reference, amount) or within N days. */
  payment: { kind: "cash_before_delivery"; methodName: string; reference: string | null; amountCents: number } | { kind: "pay_later"; days: number } | null;
  /** A rejected order the customer had already paid for: hand this back to them (0 once refunded). */
  refundDueCents: number;
  /** That refund, once recorded: when and its reference. */
  refundedAt: string | null;
  refundReference: string | null;
  /** Cancelled after approval: by whom, when, why, and what the customer got back. */
  cancelledByName: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  /** "B/C before / after delivery": what the customer owes on other invoices, and with this order.
   * Live while pending; frozen at approval. Null for a rejected order. */
  balanceBeforeCents: number | null;
  balanceAfterCents: number | null;
  /** When the goods are planned to reach the customer (YYYY-MM-DD), when given. */
  deliveryDate: string | null;
  customerSalesRegion: string | null;
  customerLocation: string | null;
  /** To prefill the delivery note's customer contact. */
  customerPhone: string | null;
  actions: OrderRequestActions;
};

export type OrderRequestLine = {
  productId: string;
  productName: string;
  brand?: string | null;
  categoryName?: string | null;
  quantity: number;
  unitCode: string | null;
  unitFactor: number | null;
  unitPriceCents: number;
  discountAmountCents: number;
  lineTotalCents: number;
};

export type OrderRequestDetail = OrderRequestListItem & {
  dueDate: string;
  invoiceNotes: string | null;
  lines: OrderRequestLine[];
  serviceCharges: Array<{ name: string; feeCents: number }>;
  delivery: OrderRequestContent["delivery"] | null;
  /** Once dispatched: every rider taking it, main one first. */
  dispatchRiders: string[];
  /** The editable content, for the edit form. */
  payload: OrderRequestPayload;
  /** Pending only: null when every line is in stock at the stock location now, else why approval would fail. */
  stockProblem: string | null;
  events: OrderEvent[];
  /** Photos of the signed delivery note, oldest first (custom profile feature "deliveryProof"). */
  deliveryProofs: DeliveryProof[];
  /** Whether marking it delivered (and completing it) needs one of those photos. */
  proofRequired: boolean;
};

export type DeliveryProof = { id: string; at: string; by: string; byName: string; sizeBytes: number };

/** Order Fulfilment → Deliver: mark delivered (and attach the signed delivery note) on orders they placed. */
function placedWithDeliver(actor: Actor, row: OrderRequestRow): boolean {
  return row.requestedById === actor.id && can(actor, "order_fulfilment", "deliver");
}

/** Order Requests → Complete: complete orders they placed, without approving anything. */
function placedWithComplete(actor: Actor, row: OrderRequestRow): boolean {
  return row.requestedById === actor.id && can(actor, "order_requests", "complete");
}

function actionsFor(actor: Actor, row: OrderRequestRow, stockLocationId: string | null, invoiceCancelled: boolean): OrderRequestActions {
  const approver = can(actor, "order_requests", "approve");
  const fulfiler = can(actor, "order_fulfilment", "edit") && inFulfilmentScope(actor, stockLocationId) && !invoiceCancelled;
  const pending = row.status === "pending";
  return {
    edit: pending && (approver || can(actor, "order_requests", "edit") || (row.requestedById === actor.id && can(actor, "order_requests", "create"))),
    approve: pending && approver,
    reject: pending && approver,
    release: row.status === "approved" && fulfiler,
    deliver: row.status === "released" && !invoiceCancelled && (fulfiler || placedWithDeliver(actor, row)),
    complete: row.status === "delivered" && !invoiceCancelled && (approver || placedWithComplete(actor, row)),
    cancel: CANCELLABLE.includes(row.status as OrderRequestStatus) && approver && !invoiceCancelled,
    markRefunded: row.status === "rejected" && approver && row.refundedAt === null && paidBeforeDelivery(row) > 0,
    attachProof: PROOF_STAGES.includes(row.status as OrderRequestStatus) && (fulfiler || (approver && !invoiceCancelled) || (placedWithDeliver(actor, row) && !invoiceCancelled)),
  };
}

function paymentOf(row: OrderRequestRow): OrderRequestListItem["payment"] {
  const terms = storedTermsOf(row);
  if (!terms) return null;
  return terms.kind === "pay_later"
    ? { kind: "pay_later", days: terms.days }
    : { kind: "cash_before_delivery", methodName: terms.paymentMethodName, reference: terms.reference, amountCents: terms.amountCents };
}

function balancesOf(row: OrderRequestRow, owing: Map<string, number>): { balanceBeforeCents: number | null; balanceAfterCents: number | null } {
  if (row.status === "rejected") return { balanceBeforeCents: null, balanceAfterCents: null };
  if (row.status !== "pending") return { balanceBeforeCents: row.balanceBeforeCents, balanceAfterCents: row.balanceAfterCents };
  const before = owing.get(row.customerId) ?? 0;
  return { balanceBeforeCents: before, balanceAfterCents: before + row.totalCents - paidBeforeDelivery(row) };
}

function paidBeforeDelivery(row: OrderRequestRow): number {
  const terms = storedTermsOf(row);
  return terms?.kind === "cash_before_delivery" ? terms.amountCents : 0;
}

/** Who sees which orders: anyone who can view or approve requests sees all; the stock location's
 * fulfilment staff see approved ones leaving from it; everyone sees the requests they placed. */
function visibleTo(actor: Actor, row: OrderRequestRow, stockLocationId: string | null, ownOnly: boolean): boolean {
  if (row.requestedById === actor.id) return true;
  // Tagged in its comments (order-request-comment-service.ts): asked to help with this one order.
  if (row.mentionedIds.includes(actor.id)) return true;
  // ownRecordsOnly: a shared customer (handlerIds) is shared, its orders are not: each salesperson sees
  // only the orders they placed, never a co-handler's.
  // Custom profile feature "ownRecordsOnly": "view" no longer shows everyone's orders, except to a
  // Manager, who oversees them all (the client, 2026-12-07); salespeople still see only their own.
  if ((!ownOnly || actor.roleName === "manager") && (can(actor, "order_requests", "view") || can(actor, "order_requests", "approve"))) return true;
  // Fulfilment shows others' orders to whoever works them; with ownRecordsOnly a look-only grant
  // (e.g. a Manager who also sells) or "deliver" (own orders only) is not enough: they must dispatch.
  const fulfils = can(actor, "order_fulfilment", "view") && (!ownOnly || can(actor, "order_fulfilment", "edit"));
  return row.status !== "pending" && row.status !== "rejected" && fulfils && inFulfilmentScope(actor, stockLocationId);
}

async function toListItems(tx: Prisma.TransactionClient, tenantId: string, actor: Actor, rows: OrderRequestRow[]): Promise<OrderRequestListItem[]> {
  const mainId = await mainStoreId(tx, tenantId);
  const ownOnly = (await ownRecordsInTx(tx, tenantId, recordsViewer(actor))) !== null;
  const seesBalances = ["view", "create", "edit", "approve"].some((action) => can(actor, "order_requests", action));
  const visible = rows.filter((row) => visibleTo(actor, row, row.stockSource === "main_store" ? mainId : row.locationId, ownOnly));
  if (visible.length === 0) return [];
  const employeeIds = [
    ...new Set(visible.flatMap((row) => [row.requestedById, row.decidedById, row.cancelledById].filter((id): id is string => Boolean(id)))),
  ];
  const saleIds = visible.map((row) => row.saleId).filter((id): id is string => Boolean(id));
  const pendingCustomerIds = visible.filter((row) => row.status === "pending").map((row) => row.customerId);
  const [customers, employees, locations, sales, owing] = await Promise.all([
    tx.customer.findMany({
      where: { id: { in: [...new Set(visible.map((row) => row.customerId))] } },
      select: { id: true, name: true, phone: true, salesRegion: true, physicalAddress: true },
    }),
    tx.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, firstName: true, lastName: true } }),
    tx.location.findMany({ where: { tenantId }, select: { id: true, locationName: true, displayName: true } }),
    tx.sale.findMany({ where: { id: { in: saleIds } }, select: { id: true, invoiceNumber: true, paymentStatus: true, dueDate: true, delivery: true } }),
    customersOweCents(tx, pendingCustomerIds),
  ]);
  const customerById = new Map(customers.map((row) => [row.id, row]));
  const customerName = new Map(customers.map((row) => [row.id, row.name]));
  const employeeName = new Map(employees.map((row) => [row.id, fullName(row)]));
  const locationName = new Map(locations.map((row) => [row.id, row.displayName || row.locationName]));
  const saleById = new Map(sales.map((row) => [row.id, row]));

  return visible.map((row) => {
    const stockLocationId = row.stockSource === "main_store" ? mainId : row.locationId;
    const sale = row.saleId ? saleById.get(row.saleId) : undefined;
    const invoiceCancelled = sale?.paymentStatus === "cancelled";
    return {
      id: row.id,
      requestNumber: row.requestNumber,
      status: row.status as OrderRequestStatus,
      customerId: row.customerId,
      customerName: customerName.get(row.customerId) ?? "",
      locationId: row.locationId,
      locationName: locationName.get(row.locationId) ?? "",
      stockSource: row.stockSource as "storefront" | "main_store",
      stockLocationId,
      stockLocationName: (stockLocationId && locationName.get(stockLocationId)) || "",
      totalCents: row.totalCents,
      requestedById: row.requestedById,
      requestedByName: employeeName.get(row.requestedById) ?? "",
      requestedAt: row.requestedAt.toISOString(),
      edited: row.editedAt !== null,
      decidedByName: row.decidedById ? (employeeName.get(row.decidedById) ?? "") : null,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      rejectReason: row.rejectReason,
      saleId: row.saleId,
      invoiceNumber: sale?.invoiceNumber ?? null,
      deliveryNoteNumber: ((sale?.delivery as { deliveryNoteNumber?: string } | null)?.deliveryNoteNumber) ?? null,
      releasedAt: row.releasedAt?.toISOString() ?? null,
      deliveredAt: row.deliveredAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      invoiceCancelled,
      dueDate: sale?.dueDate ?? (row.payload as unknown as OrderRequestPayload).dueDate,
      invoicePaymentStatus: sale?.paymentStatus ?? null,
      payment: paymentOf(row),
      refundDueCents: row.status === "rejected" && row.refundedAt === null ? paidBeforeDelivery(row) : 0,
      refundedAt: row.refundedAt?.toISOString() ?? null,
      refundReference: row.refundReference,
      cancelledByName: row.cancelledById ? (employeeName.get(row.cancelledById) ?? "") : null,
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      cancelReason: row.cancelReason,
      // A customer's debt is for the people who sell to them and approve; dispatch staff don't see it.
      ...(seesBalances ? balancesOf(row, owing) : { balanceBeforeCents: null, balanceAfterCents: null }),
      deliveryDate: (row.payload as unknown as { deliveryDate?: string }).deliveryDate ?? null,
      customerSalesRegion: customerById.get(row.customerId)?.salesRegion ?? null,
      customerLocation: customerById.get(row.customerId)?.physicalAddress ?? null,
      customerPhone: customerById.get(row.customerId)?.phone ?? null,
      actions: actionsFor(actor, row, stockLocationId, invoiceCancelled),
    };
  });
}

export async function listOrderRequests(tenantId: string, employeeId: string, query: unknown): Promise<OrderRequestListItem[]> {
  const paymentRange = paymentDateRangeSchema.parse(query ?? {});
  const { status } = orderRequestListSchema.parse(query ?? {});
  return withTenantContext(tenantId, async (tx) => {
    await requireEnabled(tx, tenantId);
    const actor = await loadActor(tx, employeeId);
    const paidIds = await invoiceIdsWithPayment(tx, tenantId, paymentRange);
    const rows = await tx.orderRequest.findMany({
      where: { tenantId, ...(status ? { status } : {}), ...(paidIds ? { saleId: { in: paidIds } } : {}) },
      orderBy: { requestedAt: "desc" },
      take: 500,
    });
    return toListItems(tx, tenantId, actor, rows);
  });
}

/** What the delivery note will look like, for an order still waiting for approval (no invoice or
 * delivery note exists yet): the order's own delivery details and lines, numbered "To be issued".
 * Anyone who may open the order may preview it. Once approved, the real delivery note is used. */
export async function previewOrderDeliveryNote(tenantId: string, employeeId: string, id: string): Promise<SharedDeliveryNoteResult> {
  const detail = await getOrderRequest(tenantId, employeeId, id);
  if (!detail.delivery) throw new HttpError(400, "This order has no delivery details yet");
  const tenantRow = await prisma.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { customProfiles: true, name: true, physicalAddress: true, contactPhone: true, currency: true, vatRatePercent: true },
  });
  const input = detail.delivery as unknown as {
    riderId?: string | null; otherRiderIds?: string[]; recipientName?: string; country?: string | null; town?: string | null;
    physicalAddress?: string; notes?: string | null; logistics?: Parameters<typeof filledLogistics>[0];
  };
  return withTenantContext(tenantId, (tx) =>
    composeDeliveryNote(tx, tenantRow, {
      delivery: {
        id: "preview",
        deliveryNoteNumber: "To be issued",
        riderId: input.riderId ?? null,
        otherRiderIds: input.otherRiderIds ?? [],
        logistics: (filledLogistics(input.logistics) as NonNullable<Parameters<typeof composeDeliveryNote>[2]["delivery"]>["logistics"]) ?? null,
        recipientName: input.recipientName ?? "",
        country: input.country ?? null,
        town: input.town ?? null,
        physicalAddress: input.physicalAddress ?? "",
        notes: input.notes ?? null,
        feeCents: 0,
        isDelivered: false,
        deliveredAt: null,
      },
      items: detail.lines.map((line) => ({ productId: line.productId, quantity: line.quantity, unitPriceCents: line.unitPriceCents, unitCode: line.unitCode ?? null, unitFactor: line.unitFactor ?? null, variantLabel: null })),
      locationId: detail.locationId,
      customerId: detail.customerId,
      plannedDeliveryDate: (detail.payload as { deliveryDate?: string }).deliveryDate ?? null,
      documentType: "invoice",
      sourceDocumentLabel: "Order",
      sourceDocumentNumber: detail.requestNumber,
      dateLabel: detail.requestedAt,
    }),
  );
}

export async function getOrderRequest(tenantId: string, employeeId: string, id: string): Promise<OrderRequestDetail> {
  return withTenantContext(tenantId, async (tx) => {
    await requireEnabled(tx, tenantId);
    const actor = await loadActor(tx, employeeId);
    const row = await requireRow(tx, tenantId, id);
    const [item] = await toListItems(tx, tenantId, actor, [row]);
    if (!item) throw new NotFoundError("Order request not found");

    const payload = row.payload as unknown as OrderRequestPayload;
    const content = payload as unknown as OrderRequestContent;
    let lines: OrderRequestLine[];
    let stockProblem: string | null = null;
    const requester = await tx.employee.findUnique({ where: { id: row.requestedById }, select: { branchId: true } });
    const sale = row.saleId ? await tx.sale.findUnique({ where: { id: row.saleId }, select: { items: true, delivery: true, payments: true } }) : null;
    const saleDelivery = sale?.delivery as { riderId?: string | null; otherRiderIds?: string[] } | null | undefined;
    const dispatched = row.status === "released" || row.status === "delivered" || row.status === "completed";
    const riderIds = dispatched && saleDelivery
      ? [saleDelivery.riderId, ...(saleDelivery.otherRiderIds ?? [])].filter((value): value is string => Boolean(value))
      : [];
    const riderRows = riderIds.length > 0 ? await tx.rider.findMany({ where: { id: { in: riderIds } }, select: { id: true, name: true } }) : [];
    const dispatchRiders = riderIds
      .map((riderId) => riderRows.find((rider) => rider.id === riderId)?.name)
      .filter((name): name is string => Boolean(name));
    if (sale) {
      lines = (sale.items as unknown as OrderRequestLine[]).map((line) => ({ ...line, productName: "" }));
    } else {
      // A product deleted or a storefront closed since: the request still shows, with the reason.
      try {
        const priced = await priceContent(tx, tenantId, requester?.branchId ?? null, content, false);
        lines = priced.lines.map((line) => ({ ...line, productName: "" }));
      } catch (err) {
        lines = [];
        stockProblem = err instanceof Error ? err.message : "This order request can't be read";
      }
      if (row.status === "pending" && stockProblem === null) {
        stockProblem = await priceContent(tx, tenantId, requester?.branchId ?? null, content, true)
          .then(() => null)
          .catch((err: unknown) => (err instanceof Error ? err.message : "This order can't be approved as it stands"));
      }
    }
    const products = await tx.product.findMany({
      where: { id: { in: lines.map((line) => line.productId) } },
      select: { id: true, name: true, brand: true, categoryId: true },
    });
    const productById = new Map(products.map((product) => [product.id, product]));
    const categoryIds = products.map((product) => product.categoryId).filter((value): value is string => Boolean(value));
    const categories = categoryIds.length > 0 ? await tx.category.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } }) : [];
    const categoryName = new Map(categories.map((category) => [category.id, category.name]));

    return {
      ...item,
      dueDate: item.dueDate ?? payload.dueDate,
      invoiceNotes: payload.invoiceNotes ?? null,
      lines: lines.map((line) => ({
        productId: line.productId,
        productName: productById.get(line.productId)?.name ?? "",
        brand: productById.get(line.productId)?.brand ?? null,
        categoryName: categoryName.get(productById.get(line.productId)?.categoryId ?? "") ?? null,
        quantity: line.quantity,
        unitCode: line.unitCode ?? null,
        unitFactor: line.unitFactor ?? null,
        unitPriceCents: line.unitPriceCents,
        discountAmountCents: line.discountAmountCents,
        lineTotalCents: line.lineTotalCents,
      })),
      serviceCharges: (payload.serviceCharges ?? []).map((charge) => ({ name: charge.name, feeCents: charge.feeCents })),
      delivery: payload.delivery ?? null,
      dispatchRiders,
      payload,
      stockProblem,
      events: [...(row.events as unknown as OrderEvent[]), ...(await paymentEvents(tx, tenantId, sale?.payments))].sort((a, b) => a.at.localeCompare(b.at)),
      deliveryProofs: proofsOf(row),
      proofRequired: await proofRequired(tx, tenantId),
    };
  });
}

/** What a customer owes on unpaid invoices right now ("B/C before delivery"), for the order form. */
export async function customerOrderBalance(
  tenantId: string,
  employeeId: string,
  input: unknown,
): Promise<{ owesCents: number; credit: { enforced: boolean; limitCents: number | null; usedCents: number; availableCents: number | null } }> {
  const { customerId, orderRequestId } = orderCustomerBalanceSchema.parse(input);
  return withTenantContext(tenantId, async (tx) => {
    await requireEnabled(tx, tenantId);
    const actor = await loadActor(tx, employeeId);
    const customer = await tx.customer.findUnique({ where: { id: customerId }, select: { tenantId: true } });
    if (!customer || customer.tenantId !== tenantId) throw new NotFoundError("Customer not found");
    await assertMayUseCustomer(tx, tenantId, recordsViewer(actor), customerId);
    const standing = await creditStanding(tx, tenantId, customerId, { orderRequestId });
    return {
      owesCents: (await customersOweCents(tx, [customerId])).get(customerId) ?? 0,
      // For the order forms: custom profile "creditLimitEnforced" pre-check (the server checks again).
      credit: { enforced: standing.enforced, limitCents: standing.creditLimitCents, usedCents: standing.usedCents, availableCents: standing.availableCents },
    };
  });
}

/** Counts of orders waiting on this employee — the apps' badges and desktop's notifications. */
export type OrderRequestAttention = { toApprove: number; toRelease: number; toDeliver: number; toComplete: number; latestPendingAt: string | null };

export async function orderRequestAttention(tenantId: string, employeeId: string): Promise<OrderRequestAttention> {
  return withTenantContext(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { customProfiles: true } });
    const none: OrderRequestAttention = { toApprove: 0, toRelease: 0, toDeliver: 0, toComplete: 0, latestPendingAt: null };
    if (!hasProfileFeature(tenant.customProfiles, "orderApprovals")) return none;
    const actor = await loadActor(tx, employeeId);
    const rows = await tx.orderRequest.findMany({ where: { tenantId, status: { in: ["pending", "approved", "released", "delivered"] } } });
    const items = await toListItems(tx, tenantId, actor, rows);
    const pending = items.filter((item) => item.actions.approve);
    return {
      toApprove: pending.length,
      toRelease: items.filter((item) => item.actions.release).length,
      toDeliver: items.filter((item) => item.actions.deliver).length,
      toComplete: items.filter((item) => item.actions.complete).length,
      latestPendingAt: pending.map((item) => item.requestedAt).sort().at(-1) ?? null,
    };
  });
}

const REMIND_AFTER_MS = 18 * 60 * 60 * 1000;
const REMIND_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Item 9 of the order flow: a delivered order nobody has completed 18 hours after delivery reminds the
 * salesperson who placed it, the Managers and the Super Admins, then again every 24 hours until it is
 * completed (completionRemindedAt). Run by order-reminder-scheduler.ts on the primary copy only.
 */
export async function remindUncompletedOrders(now: Date = new Date()): Promise<number> {
  const tenants = await prisma.tenant.findMany({ where: { customProfiles: { isEmpty: false } }, select: { id: true, customProfiles: true } });
  let reminded = 0;
  for (const tenant of tenants) {
    if (!hasProfileFeature(tenant.customProfiles, "orderApprovals")) continue;
    const notices: Notice[] = await withTenantContext(tenant.id, async (tx) => {
      const due = await tx.orderRequest.findMany({
        where: {
          tenantId: tenant.id,
          status: "delivered",
          deliveredAt: { lte: new Date(now.getTime() - REMIND_AFTER_MS) },
          OR: [{ completionRemindedAt: null }, { completionRemindedAt: { lte: new Date(now.getTime() - REMIND_EVERY_MS) } }],
        },
        take: 200,
      });
      if (due.length === 0) return [];
      const managers = await managersAndAdmins(tx, tenant.id);
      const out: Notice[] = [];
      for (const row of due) {
        // Claimed with a conditional update, so a reminder goes out once per period.
        const claimed = await tx.orderRequest.updateMany({
          where: { id: row.id, status: "delivered", completionRemindedAt: row.completionRemindedAt },
          data: { completionRemindedAt: now },
        });
        if (claimed.count === 0) continue;
        const hours = Math.floor((now.getTime() - row.deliveredAt!.getTime()) / (60 * 60 * 1000));
        out.push({
          employeeIds: [...new Set([row.requestedById, ...managers])],
          id: row.id,
          ...notificationText("reminder", row.requestNumber, `${await customerName(tx, row.customerId)} · delivered ${hours}h ago · Tap to complete`),
        });
      }
      return out;
    });
    send(tenant.id, notices);
    reminded += notices.length;
  }
  return reminded;
}
