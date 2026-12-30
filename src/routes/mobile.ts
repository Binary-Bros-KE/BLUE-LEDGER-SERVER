import { getCustomerBalanceHistory } from "../services/customer-balance-history-service.js";
import * as afterSalesService from "../services/after-sales-service.js";
import { paymentDateRangeSchema } from "../lib/invoice-payment-filter.js";
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import rateLimit from "express-rate-limit";
import { HttpError } from "../lib/http-error.js";
import { logPhoneDecisionDevice, phoneDeviceLabel } from "../lib/decision-device.js";
import * as shiftService from "../services/shift-service.js";
import { latestUsdRate } from "../lib/exchange-rates.js";
import { hasProfileFeature } from "../lib/custom-profiles.js";
import { getDropshipPriceReport } from "../services/dropship-report-service.js";
import { listPosterProducts } from "../services/mobile-posters-service.js";
import { getOnlineOrder, listOnlineOrders } from "../services/mobile-online-orders-service.js";
import { requireMobileAuth, requireMobilePermission, requireMobilePermissionAnyOf, requireOwnerAppAccess, requireSuperAdmin } from "../middleware/mobile-auth.js";
import type { MobileSession } from "../middleware/mobile-auth.js";
import { assertMayUseCustomer, ownRecordsInTx, type RecordsViewer } from "../lib/own-records.js";
import {
  mobileBooleanValueSchema,
  mobileCancellationDecisionSchema,
  mobileDashboardQuerySchema,
  mobileMpesaStatusSchema,
  mobileQuotationStatusSchema,
  mobileSaleReturnRequestSchema,
  mobileRequestCancelSchema,
  mobileSalesQuerySchema,
  mobileStockLedgerQuerySchema,
  mobileShareLinkSchema,
  mobileShareRecipientQuerySchema,
  mobileStkPushSchema,
  salesReportPeriodQuerySchema,
} from "../schemas/mobile.js";
import * as mobileAuthService from "../services/mobile-auth-service.js";
import * as mobileCashUpService from "../services/mobile-cashup-service.js";
import * as mobileCheckoutService from "../services/mobile-checkout-service.js";
import * as mobileCustomersService from "../services/mobile-customers-service.js";
import * as mobileDirectoryService from "../services/mobile-directory-service.js";
import * as mobileEmployeesService from "../services/mobile-employees-service.js";
import * as mobileExpensesService from "../services/mobile-expenses-service.js";
import { createBalanceForward } from "../services/balance-forward-service.js";
import * as mobileInventoryService from "../services/mobile-inventory-service.js";
import { searchProductCatalogue } from "../lib/product-catalogue.js";
import * as mobileInvoicesService from "../services/mobile-invoices-service.js";
import * as orderRequestService from "../services/order-request-service.js";
import * as orderCommentService from "../services/order-request-comment-service.js";
import * as customerExportService from "../services/customer-export-service.js";
import * as mobileMetricsService from "../services/mobile-metrics-service.js";
import * as mobilePurchasesService from "../services/mobile-purchases-service.js";
import * as mobileRequisitionsService from "../services/mobile-requisitions-service.js";
import * as mobileProductsService from "../services/mobile-products-service.js";
import * as mobileGoodsReceivedService from "../services/mobile-goods-received-service.js";
import * as goodsReceiptRequestService from "../services/goods-receipt-request-service.js";
import * as mobileQuotationsService from "../services/mobile-quotations-service.js";
import * as mobileReportsService from "../services/mobile-reports-service.js";
import * as mobileRidersService from "../services/mobile-riders-service.js";
import * as mobileSubscriptionsService from "../services/mobile-subscriptions-service.js";
import * as mobileCreditNotesService from "../services/mobile-credit-notes-service.js";
import * as mobileSaleAdjustmentsService from "../services/mobile-sale-adjustments-service.js";
import * as mobileSalesReportService from "../services/mobile-sales-report-service.js";
import * as mobileRolesService from "../services/mobile-roles-service.js";
import * as mobileSalesService from "../services/mobile-sales-service.js";
import * as mobileSettingsService from "../services/mobile-settings-service.js";
import * as mobileStockLedgerService from "../services/mobile-stock-ledger-service.js";
import * as mobileShareRecipientService from "../services/mobile-share-recipient-service.js";
import * as mobileSuppliersService from "../services/mobile-suppliers-service.js";
import * as mobileTransactionsService from "../services/mobile-transactions-service.js";
import * as mobileWorkingHoursService from "../services/mobile-working-hours-service.js";
import * as mpesaService from "../services/mpesa-service.js";
import * as mpesaVerification from "../services/mpesa-verification-service.js";
import { createShareLink } from "../services/share-service.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { getTeamDashboard, requireBusinessFigures } from "../services/team-dashboard-service.js";
import { OWNER_APP_DEVICE_ID, resolveMobileLocation } from "../services/mobile-checkout-service.js";
import { getSalePushStatus, removeSalePushSubscription, saveSalePushSubscription, sendTestSalePush } from "../services/sale-notification-service.js";

/** Read-only Owner App — see plan notes in schema.prisma's MobileLoginAttempt comment. Deliberately
 * NOT behind requireAuth (that's the Blue Ledger Account/JWT system) — this is a tenant Employee
 * logging in with the same credentials they already use on the DESKTOP POS. */
export const mobileRouter = Router();
// Records which phone made each approve/reject (lib/decision-device.ts).
mobileRouter.use(logPhoneDecisionDevice);

/** With Customer Order Requests on (custom profile "orderApprovals"), only approvers create or change
 * invoices directly; everyone else places a request — see order-request-service.ts. */
async function requireDirectInvoicing(req: Request, _res: Response, next: NextFunction): Promise<void> {
  await orderRequestService.assertMayInvoiceDirectly(req.mobileSession!.tenantId, req.mobileSession!.employeeId);
  next();
}

/** With Customer Order Requests on, every sale goes through a request: no checkout (cash) sales,
 * no quotation → sale. Queued offline checkouts are refused too: none can exist (Checkout is hidden). */
async function requireCheckoutSelling(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (await orderRequestService.orderApprovalsEnabled(req.mobileSession!.tenantId)) {
    throw new HttpError(403, "Sales at this business go through Customer Order Requests: place an order request instead.");
  }
  next();
}

/** A 6-digit PIN is only 1,000,000 combinations — this is the first credential-guessing surface in
 * SERVER exposed to the public internet (activation's license-key endpoints have no equivalent
 * throttle, but a license key is a full UUID, not a brute-forceable PIN). Generous enough not to
 * lock out a shop's shared wifi; the real per-account lockout is mobile-auth-service.ts's
 * MobileLoginAttempt counter, keyed by (tenant, employeeCode) rather than IP. */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts from this network. Try again later." },
});

mobileRouter.post("/login", loginLimiter, async (req, res) => {
  const result = await mobileAuthService.loginMobile(req.body);
  res.json(result);
});

mobileRouter.get("/me", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileDirectoryService.getMe(req.mobileSession!.tenantId, req.mobileSession!.employeeId);
  res.json(result);
});

// A custom role gets its own permission-built dashboard (team-dashboard-service.ts), never the
// business money figures below.
mobileRouter.get("/team-dashboard", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await getTeamDashboard(req.mobileSession!.tenantId, req.mobileSession!.employeeId));
});

mobileRouter.get("/dashboard", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  await requireBusinessFigures(req.mobileSession!.tenantId, req.mobileSession!.employeeId);
  const parsed = mobileDashboardQuerySchema.parse(req.query);
  const result = await mobileMetricsService.getOwnerDashboard(
    req.mobileSession!.tenantId,
    parsed.period,
    parsed.timezoneOffsetMinutes,
    parsed.locationId ?? null,
    req.mobileSession!.employeeId,
  );
  res.json(result);
});

// employees.view on both directory reads — same grant APP's Employees tab already requires to be
// visible at all (navigation.ts); previously only the UI enforced it.
mobileRouter.get("/employees", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("employees", "view"), async (req, res) => {
  const result = await mobileDirectoryService.listEmployees(req.mobileSession!.tenantId, req.mobileSession!.employeeId);
  res.json(result);
});

/** Roles & Permissions (mobile-roles-service.ts) — the same roles.view/create/edit DESKTOP checks. */
mobileRouter.get("/roles/manage", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("roles", "view"), async (req, res) => {
  res.json(await mobileRolesService.listRoles(req.mobileSession!.tenantId));
});

mobileRouter.post("/roles", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("roles", "create"), async (req, res) => {
  res.status(201).json(await mobileRolesService.createRole(req.mobileSession!, req.body));
});

mobileRouter.patch("/roles/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("roles", "edit"), async (req, res) => {
  res.json(await mobileRolesService.updateRole(req.mobileSession!, req.params.id as string, req.body));
});

/** Backs the Employees tab's role picker (Add employee / Edit access). Same employees.view gate the
 * tab itself needs — a role's bare name and Super Admin flag aren't sensitive beyond that. */
mobileRouter.get("/roles", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("employees", "view"), async (req, res) => {
  const result = await mobileEmployeesService.listRoles(req.mobileSession!.tenantId);
  res.json(result);
});

/** System-access management — see mobile-employees-service.ts's own doc comment for the guard rules
 * (branch scope, Super-Admin-only-by-Super-Admin, no self-lockout). Same employees.create/edit
 * actions DESKTOP's own employee-service.ts checks. */
mobileRouter.post("/employees", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("employees", "create"), async (req, res) => {
  const result = await mobileEmployeesService.createEmployee(req.mobileSession!, req.body);
  res.status(201).json(result);
});

mobileRouter.patch(
  "/employees/:id/access",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("employees", "edit"),
  async (req, res) => {
    const result = await mobileEmployeesService.updateEmployeeAccess(req.mobileSession!, req.params.id as string, req.body);
    res.json(result);
  },
);

mobileRouter.patch(
  "/employees/:id/details",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("employees", "edit"),
  async (req, res) => {
    const result = await mobileEmployeesService.updateEmployeeDetails(req.mobileSession!, req.params.id as string, req.body);
    res.json(result);
  },
);

/** Changing your OWN PIN needs no employees.edit grant (any employee can do that, same as on the
 * POS itself); resetting anyone else's does. */
mobileRouter.post(
  "/employees/:id/pin",
  requireMobileAuth,
  requireOwnerAppAccess,
  async (req, res, next) => {
    if (req.params.id === req.mobileSession!.employeeId) return next();
    return requireMobilePermission("employees", "edit")(req, res, next);
  },
  async (req, res) => {
    const result = await mobileEmployeesService.resetEmployeePin(req.mobileSession!, req.params.id as string, req.body);
    res.json(result);
  },
);

mobileRouter.get("/employees/:id/salaries", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("employees", "view"), async (req, res) => {
  const result = await mobileDirectoryService.getEmployeeSalaries(req.mobileSession!.tenantId, req.params.id as string);
  res.json(result);
});

mobileRouter.get("/locations", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileSalesService.listLocations(req.mobileSession!.tenantId);
  res.json(result);
});

mobileRouter.get("/storefronts", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileSalesService.listActiveStorefronts(req.mobileSession!.tenantId);
  res.json(result);
});

mobileRouter.get("/sales", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = mobileSalesQuerySchema.parse(req.query);
  const result = await mobileSalesService.listSales(req.mobileSession!.tenantId, parsed.locationId ?? null);
  res.json(result);
});

/** Real, from-scratch checkout — see mobile-checkout-service.ts's own doc comment for why this is a
 * dedicated endpoint rather than routed through the generic /sync/push pipeline. Gated by
 * "sales"/"create" specifically (beyond the base owner_app.view every mobile route already
 * requires) — the same permission DESKTOP's own completeSale() checks, so granting a role
 * mobile-checkout access is just the normal Roles & Permissions screen, nothing mobile-specific to
 * configure. */
mobileRouter.post("/sales", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "create"), requireCheckoutSelling, async (req, res) => {
  const result = await mobileCheckoutService.checkout(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.body);
  res.status(201).json(result);
});

mobileRouter.get("/sales/:id", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileSalesService.getSale(req.mobileSession!.tenantId, req.params.id as string);
  if (!result) {
    res.status(404).json({ error: "Sale not found" });
    return;
  }
  res.json(result);
});

mobileRouter.get("/sales/:id/delivery-note", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileSalesService.getSaleDeliveryNote(req.mobileSession!.tenantId, req.params.id as string);
  if (!result) {
    res.status(404).json({ error: "Delivery note not found" });
    return;
  }
  res.json(result);
});

mobileRouter.post(
  "/sales/:id/include-tax-breakdown",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  async (req, res) => {
    const parsed = mobileBooleanValueSchema.parse(req.body);
    const result = await mobileSalesService.setSaleIncludeTaxBreakdown(req.mobileSession!.tenantId, req.params.id as string, parsed.value);
    res.json(result);
  },
);

mobileRouter.post(
  "/sales/:id/include-business-info",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  async (req, res) => {
    const parsed = mobileBooleanValueSchema.parse(req.body);
    const result = await mobileSalesService.setSaleIncludeBusinessInfo(req.mobileSession!.tenantId, req.params.id as string, parsed.value);
    res.json(result);
  },
);

mobileRouter.post(
  "/sales/:id/delivery/delivered",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  async (req, res) => {
    const parsed = mobileBooleanValueSchema.parse(req.body);
    const result = await mobileSalesService.setSaleDeliveryDelivered(req.mobileSession!.tenantId, req.params.id as string, parsed.value);
    res.json(result);
  },
);

mobileRouter.get("/sales/:id/returnable-items", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileSalesService.getSaleReturnableItems(req.mobileSession!.tenantId, req.params.id as string);
  res.json(result);
});

mobileRouter.post(
  "/sales/:id/request-return",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  async (req, res) => {
    const parsed = mobileSaleReturnRequestSchema.parse(req.body);
    const approveNow = parsed.approveNow === true && canApprove(req.mobileSession!);
    if (parsed.approveNow && !approveNow) throw new HttpError(403, "Only someone who can approve returns can return directly — send it as a request instead.");
    const result = await mobileSalesService.requestSaleReturn(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, parsed, approveNow);
    res.status(201).json(result);
  },
);

/** Same rule requireMobilePermission("approvals", "approve") applies, as a yes/no. */
function canApprove(session: { isSuperAdmin?: boolean; permissions?: Record<string, string[]> }): boolean {
  return session.isSuperAdmin === true || (session.permissions?.["approvals"] ?? []).includes("approve");
}

// Sale voids — mobile-sale-adjustments-service.ts. A request needs sales.edit (DESKTOP's own gate);
// approveNow additionally needs approvals.approve.
mobileRouter.post("/sales/:id/request-void", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "edit"), async (req, res) => {
  const approveNow = req.body?.approveNow === true && canApprove(req.mobileSession!);
  if (req.body?.approveNow === true && !approveNow) {
    throw new HttpError(403, "Only someone who can approve voids can void directly — send it as a request instead.");
  }
  const result = await mobileSaleAdjustmentsService.requestSaleVoid(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body, approveNow);
  res.status(201).json(result);
});

/** Approvals tab "Recent Decisions" — the latest approved/rejected voids, returns, invoice
 * cancellations, expenses and goods received notes, with the device each was decided on. */
mobileRouter.get("/approvals/recent", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("approvals", "approve"), async (req, res) => {
  res.json(await mobileSaleAdjustmentsService.listRecentDecisions(req.mobileSession!.tenantId));
});

// Approvals queue for voids + returns (invoice cancellations have their own routes below).
mobileRouter.get("/approvals/sale-adjustments", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("approvals", "approve"), async (req, res) => {
  res.json(await mobileSaleAdjustmentsService.listPendingSaleAdjustments(req.mobileSession!.tenantId));
});

mobileRouter.post(
  "/approvals/sale-adjustments/:kind/:id/:decision",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("approvals", "approve"),
  async (req, res) => {
    const kind = req.params.kind === "void" ? "void" : req.params.kind === "return" ? "return" : null;
    const decision = req.params.decision === "approve" ? "approved" : req.params.decision === "reject" ? "rejected" : null;
    if (!kind || !decision) throw new HttpError(404, "Not found");
    const result = await mobileSaleAdjustmentsService.decideSaleAdjustment(
      req.mobileSession!.tenantId,
      req.mobileSession!.employeeId,
      kind,
      req.params.id as string,
      decision,
      req.body,
    );
    res.json(result);
  },
);

/** Branch staff see only their own storefront's invoices (they can only take payments on those —
 * applyPayment); a Super Admin or an unassigned employee sees every storefront's. */
mobileRouter.get("/invoices", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const session = req.mobileSession!;
  const parsed = mobileSalesQuerySchema.parse(req.query);
  const scope = await reportLocationScope(session.tenantId, session.employeeId, session.isSuperAdmin ?? false);
  const result = await mobileSalesService.listInvoices(session.tenantId, scope ?? parsed.locationId ?? null, await ownCustomersOf(session), paymentDateRangeSchema.parse(req.query));
  res.json(result);
});

mobileRouter.post(
  "/invoices",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "create"),
  requireDirectInvoicing,
  async (req, res) => {
    const result = await mobileInvoicesService.createInvoice(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.body);
    res.status(201).json(result);
  },
);

mobileRouter.get("/invoices/:id/edit", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileInvoicesService.getInvoiceEditData(req.mobileSession!.tenantId, req.params.id as string);
  res.json(result);
});

mobileRouter.put(
  "/invoices/:id",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  requireDirectInvoicing,
  async (req, res) => {
    const result = await mobileInvoicesService.updateInvoice(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body);
    res.json(result);
  },
);

mobileRouter.post(
  "/invoices/:id/payments",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  async (req, res) => {
    const result = await mobileInvoicesService.recordPayment(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body);
    res.status(201).json(result);
  },
);

mobileRouter.post(
  "/invoices/:id/mark-paid",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  async (req, res) => {
    const result = await mobileInvoicesService.markPaid(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body);
    res.status(201).json(result);
  },
);

/** The KRA certificate number for an invoice's withholding VAT (lib/withholding-vat.ts). */
mobileRouter.post(
  "/invoices/:id/withholding-certificate",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  async (req, res) => {
    const certificate = String((req.body as { certificate?: unknown } | null)?.certificate ?? "").trim().slice(0, 100);
    res.json(await mobileInvoicesService.setWithholdingCertificate(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, certificate));
  },
);

// Self-approved direct cancel — same "approvals":"approve" gate DESKTOP's own cancelInvoiceDirect
// requires (not "sales":"edit"); a plain Cashier won't have this by default. See the async
// request/approve/reject routes below for the lower-permission-staff workflow.
mobileRouter.post(
  "/invoices/:id/cancel",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("approvals", "approve"),
  async (req, res) => {
    const reason = typeof req.body?.reason === "string" ? req.body.reason : undefined;
    const result = await mobileInvoicesService.cancelInvoice(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, reason);
    res.json(result);
  },
);

// A cashier's request to cancel an invoice — gated by "sales":"edit" (the permission a normal
// Cashier already has), not "approvals":"approve". Mirrors DESKTOP's own requestInvoiceCancel route.
mobileRouter.post(
  "/invoices/:id/request-cancel",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  async (req, res) => {
    const { reason, notes } = mobileRequestCancelSchema.parse(req.body);
    const result = await mobileInvoicesService.requestInvoiceCancel(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, reason, notes);
    res.status(201).json(result);
  },
);

// Approvals inbox — every invoice-cancellation request still awaiting a decision, tenant-wide.
mobileRouter.get(
  "/approvals/invoice-cancellations",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("approvals", "approve"),
  async (req, res) => {
    const result = await mobileInvoicesService.listPendingInvoiceCancellations(req.mobileSession!.tenantId);
    res.json(result);
  },
);

mobileRouter.post(
  "/approvals/invoice-cancellations/:id/approve",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("approvals", "approve"),
  async (req, res) => {
    const { notes } = mobileCancellationDecisionSchema.parse(req.body);
    const result = await mobileInvoicesService.approveInvoiceCancel(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, notes);
    res.json(result);
  },
);

mobileRouter.post(
  "/approvals/invoice-cancellations/:id/reject",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("approvals", "approve"),
  async (req, res) => {
    const { notes } = mobileCancellationDecisionSchema.parse(req.body);
    const result = await mobileInvoicesService.rejectInvoiceCancel(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, notes);
    res.json(result);
  },
);

/** Custom profile feature "ownRecordsOnly" (lib/own-records.ts): the employee to restrict customers to, or null. */
async function ownCustomersOf(session: MobileSession): Promise<string | null> {
  return withTenantContext(session.tenantId, (tx) => ownRecordsInTx(tx, session.tenantId, ownRecordsViewer(session)));
}

function ownRecordsViewer(session: MobileSession): RecordsViewer {
  return { employeeId: session.employeeId, isSuperAdmin: session.isSuperAdmin ?? false, permissions: session.permissions };
}

/** Every /customers/:id route: a restricted employee only reaches customers they created. */
const requireOwnCustomer: RequestHandler = async (req, _res, next) => {
  try {
    const session = req.mobileSession!;
    await withTenantContext(session.tenantId, (tx) => assertMayUseCustomer(tx, session.tenantId, ownRecordsViewer(session), req.params.id as string));
    next();
  } catch (err) {
    next(err);
  }
};

/** A document whose body names a customer (quotations): the same rule. */
const requireOwnBodyCustomer: RequestHandler = async (req, _res, next) => {
  try {
    const session = req.mobileSession!;
    const customerId = (req.body as { customerId?: unknown } | undefined)?.customerId;
    if (typeof customerId === "string") {
      await withTenantContext(session.tenantId, (tx) => assertMayUseCustomer(tx, session.tenantId, ownRecordsViewer(session), customerId));
    }
    next();
  } catch (err) {
    next(err);
  }
};

mobileRouter.get("/customers", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileCustomersService.listCustomers(req.mobileSession!.tenantId, await ownCustomersOf(req.mobileSession!));
  res.json(result);
});

mobileRouter.post(
  "/customers",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("customers", "create"),
  async (req, res) => {
    const result = await mobileCustomersService.createCustomer(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.body);
    res.status(201).json(result);
  },
);

// Customer debt — see mobile-customers-service.ts. Seeing balances needs customers.view; collecting
// a payment needs sales.edit, the same grant as recording a payment on a single invoice.
mobileRouter.get("/customers/balances", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("customers", "view"), async (req, res) => {
  const result = await mobileCustomersService.listCustomersWithBalances(req.mobileSession!.tenantId, await ownCustomersOf(req.mobileSession!));
  res.json(result);
});

mobileRouter.get("/customers/:id/debt", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("customers", "view"), requireOwnCustomer, async (req, res) => {
  const result = await mobileCustomersService.getCustomerDebt(req.mobileSession!.tenantId, req.params.id as string);
  res.json(result);
});

mobileRouter.post("/customers/:id/payments", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "edit"), requireOwnCustomer, async (req, res) => {
  const result = await mobileCustomersService.collectCustomerPayment(
    req.mobileSession!.tenantId,
    req.mobileSession!.employeeId,
    req.params.id as string,
    req.body,
  );
  res.json(result);
});

mobileRouter.get("/riders", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileRidersService.listRiders(req.mobileSession!.tenantId);
  res.json(result);
});

mobileRouter.post(
  "/riders",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("riders", "create"),
  async (req, res) => {
    const result = await mobileRidersService.createRider(req.mobileSession!.tenantId, req.body);
    res.status(201).json(result);
  },
);

mobileRouter.get("/suppliers", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const session = req.mobileSession!;
  const result = await mobileSuppliersService.listSuppliers(session.tenantId, !mobileSuppliersService.seesInternationalSuppliers(session));
  res.json(result);
});

mobileRouter.post(
  "/suppliers",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermissionAnyOf([
    ["suppliers", "create"],
    ["local_credit_purchases", "create"],
  ]),
  async (req, res) => {
    const session = req.mobileSession!;
    const forceLocal = !mobileSuppliersService.seesInternationalSuppliers(session);
    const result = await mobileSuppliersService.createSupplier(session.tenantId, session.employeeId, req.body, { forceLocal });
    res.status(201).json(result);
  },
);

// Supplier balances — see mobile-suppliers-service.ts. Same suppliers.view / suppliers.edit grants
// DESKTOP's own supplier-balance-service.ts checks.
mobileRouter.get("/suppliers/balances", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("suppliers", "view"), async (req, res) => {
  const session = req.mobileSession!;
  const result = await mobileSuppliersService.listSuppliersWithBalances(session.tenantId, !mobileSuppliersService.seesInternationalSuppliers(session));
  res.json(result);
});

mobileRouter.get("/suppliers/:id/balance-entries", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("suppliers", "view"), async (req, res) => {
  await mobileSuppliersService.assertSupplierVisible(req.mobileSession!, req.params.id as string);
  const result = await mobileSuppliersService.listSupplierBalanceEntries(req.mobileSession!.tenantId, req.params.id as string);
  res.json(result);
});

mobileRouter.post("/suppliers/:id/balance-adjustments", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("suppliers", "edit"), async (req, res) => {
  await mobileSuppliersService.assertSupplierVisible(req.mobileSession!, req.params.id as string);
  const result = await mobileSuppliersService.adjustSupplierBalance(
    req.mobileSession!.tenantId,
    req.mobileSession!.employeeId,
    req.params.id as string,
    req.body,
  );
  res.status(201).json(result);
});

// The customer's balance history (customer-balance-history-service.ts): latest line last.
mobileRouter.get("/customers/:id/balance-history", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("customers", "view"), requireOwnCustomer, async (req, res) => {
  res.json(await getCustomerBalanceHistory(req.mobileSession!.tenantId, req.params.id as string));
});

/** Custom profile "superAdminExports": only a Super Admin generates, sees or shares a customer statement. */
const STATEMENTS_BLOCKED = "Only a Super Admin can see customer statements at this business";
async function statementsBlocked(session: MobileSession): Promise<boolean> {
  return withTenantContext(session.tenantId, async (tx) => {
    const tenant = await tx.tenant.findUnique({ where: { id: session.tenantId }, select: { customProfiles: true } });
    if (!hasProfileFeature(tenant?.customProfiles, "superAdminExports")) return false;
    const employee = await tx.employee.findUnique({ where: { id: session.employeeId }, select: { roleId: true } });
    const role = employee?.roleId ? await tx.role.findUnique({ where: { id: employee.roleId }, select: { isSuperAdmin: true } }) : null;
    return !role?.isSuperAdmin;
  });
}

mobileRouter.get("/customers/:id/statement", requireMobileAuth, requireOwnerAppAccess, requireOwnCustomer, async (req, res) => {
  if (await statementsBlocked(req.mobileSession!)) throw new HttpError(403, STATEMENTS_BLOCKED);
  const result = await mobileCustomersService.getStatement(req.mobileSession!.tenantId, req.params.id as string);
  if (!result) {
    res.status(404).json({ error: "Customer not found" });
    return;
  }
  res.json(result);
});

mobileRouter.get("/quotations", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = mobileSalesQuerySchema.parse(req.query);
  const result = await mobileQuotationsService.listQuotations(req.mobileSession!.tenantId, parsed.locationId ?? null);
  res.json(result);
});

mobileRouter.get("/quotations/:id", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileQuotationsService.getQuotation(req.mobileSession!.tenantId, req.params.id as string);
  if (!result) {
    res.status(404).json({ error: "Quotation not found" });
    return;
  }
  res.json(result);
});

mobileRouter.get("/quotations/:id/delivery-note", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileQuotationsService.getQuotationDeliveryNote(req.mobileSession!.tenantId, req.params.id as string);
  if (!result) {
    res.status(404).json({ error: "Delivery note not found" });
    return;
  }
  res.json(result);
});

mobileRouter.post(
  "/quotations/:id/include-tax-breakdown",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("quotations", "edit"),
  async (req, res) => {
    const parsed = mobileBooleanValueSchema.parse(req.body);
    const result = await mobileQuotationsService.setQuotationIncludeTaxBreakdown(req.mobileSession!.tenantId, req.params.id as string, parsed.value);
    res.json(result);
  },
);

mobileRouter.post(
  "/quotations/:id/include-business-info",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("quotations", "edit"),
  async (req, res) => {
    const parsed = mobileBooleanValueSchema.parse(req.body);
    const result = await mobileQuotationsService.setQuotationIncludeBusinessInfo(req.mobileSession!.tenantId, req.params.id as string, parsed.value);
    res.json(result);
  },
);

// "sales":"edit" here on purpose, not "quotations":"edit" — mirrors DESKTOP's own
// setDeliveryNoteDelivered, which uses a single permission gate for a delivery regardless of whether
// it's attached to a sale or a quotation (delivery-note-service.ts).
mobileRouter.post(
  "/quotations/:id/delivery/delivered",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "edit"),
  async (req, res) => {
    const parsed = mobileBooleanValueSchema.parse(req.body);
    const result = await mobileQuotationsService.setQuotationDeliveryDelivered(req.mobileSession!.tenantId, req.params.id as string, parsed.value);
    res.json(result);
  },
);

mobileRouter.post(
  "/quotations",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("quotations", "create"),
  requireOwnBodyCustomer,
  async (req, res) => {
    const result = await mobileQuotationsService.createQuotation(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.body);
    res.status(201).json(result);
  },
);

mobileRouter.get("/quotations/:id/edit", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileQuotationsService.getQuotationEditData(req.mobileSession!.tenantId, req.params.id as string);
  res.json(result);
});

mobileRouter.put(
  "/quotations/:id",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("quotations", "edit"),
  requireOwnBodyCustomer,
  async (req, res) => {
    const result = await mobileQuotationsService.updateQuotation(req.mobileSession!.tenantId, req.params.id as string, req.body);
    res.json(result);
  },
);

mobileRouter.delete(
  "/quotations/:id",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("quotations", "delete"),
  async (req, res) => {
    const result = await mobileQuotationsService.deleteQuotation(req.mobileSession!.tenantId, req.params.id as string);
    res.json(result);
  },
);

mobileRouter.post(
  "/quotations/:id/status",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("quotations", "edit"),
  async (req, res) => {
    const parsed = mobileQuotationStatusSchema.parse(req.body);
    const result = await mobileQuotationsService.setQuotationStatus(req.mobileSession!.tenantId, req.params.id as string, parsed.status);
    res.json(result);
  },
);

mobileRouter.get("/quotations/:id/stock-check", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileQuotationsService.checkQuotationStock(req.mobileSession!.tenantId, req.params.id as string);
  res.json(result);
});

mobileRouter.post(
  "/quotations/:id/convert-to-sale",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "create"),
  requireCheckoutSelling,
  async (req, res) => {
    const result = await mobileQuotationsService.convertQuotationToSale(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body);
    res.status(201).json(result);
  },
);

mobileRouter.post(
  "/quotations/:id/convert-to-invoice",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("sales", "create"),
  requireDirectInvoicing,
  async (req, res) => {
    const result = await mobileQuotationsService.convertQuotationToInvoice(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body);
    res.status(201).json(result);
  },
);

mobileRouter.get("/transactions", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = mobileSalesQuerySchema.parse(req.query);
  const result = await mobileTransactionsService.listTransactions(req.mobileSession!.tenantId, parsed.locationId ?? null, {
    employeeId: req.mobileSession!.employeeId,
    isSuperAdmin: req.mobileSession!.isSuperAdmin ?? false,
  });
  res.json(result);
});

mobileRouter.get("/sales-report/overview", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = salesReportPeriodQuerySchema.parse(req.query);
  const result = await mobileSalesReportService.getSalesReportOverview(req.mobileSession!.tenantId, parsed);
  res.json(result);
});

mobileRouter.get("/sales-report/trend", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = salesReportPeriodQuerySchema.parse(req.query);
  const result = await mobileSalesReportService.getSalesTrend(req.mobileSession!.tenantId, parsed);
  res.json(result);
});

mobileRouter.get("/sales-report/breakdowns", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = salesReportPeriodQuerySchema.parse(req.query);
  const result = await mobileSalesReportService.getSalesBreakdowns(req.mobileSession!.tenantId, parsed);
  res.json(result);
});

mobileRouter.get("/sales-report/tax", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = salesReportPeriodQuerySchema.parse(req.query);
  const result = await mobileSalesReportService.getSalesTaxBreakdown(req.mobileSession!.tenantId, parsed);
  res.json(result);
});

// The website's orders, read-only (mobile-online-orders-service.ts) — same permission the POS uses.
mobileRouter.get("/online-orders", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("online_store", "view"), async (req, res) => {
  res.json(await listOnlineOrders(req.mobileSession!.tenantId, req.query));
});

mobileRouter.get("/online-orders/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("online_store", "view"), async (req, res) => {
  res.json(await getOnlineOrder(req.mobileSession!.tenantId, String(req.params.id)));
});

// Shifts (custom profile "shiftTracking", services/shift-service.ts). These and /me stay reachable
// before the shift starts (mobile-auth.ts SHIFT_FREE_PATH); reopening is a Super Admin's.
mobileRouter.get("/shifts/me", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await shiftService.getMyShiftState(req.mobileSession!.tenantId, req.mobileSession!.employeeId));
});

mobileRouter.post("/shifts/start", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.status(201).json(await shiftService.startShift(req.mobileSession!.tenantId, req.mobileSession!.employeeId, phoneDeviceLabel(req)));
});

mobileRouter.post("/shifts/end", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await shiftService.endShift(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.body, phoneDeviceLabel(req)));
});

mobileRouter.get("/shifts", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await shiftService.listShifts(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.query));
});

mobileRouter.get("/shifts/:id", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await shiftService.getShift(req.mobileSession!.tenantId, req.mobileSession!.employeeId, String(req.params.id)));
});

mobileRouter.post("/shifts/:id/reopen", requireMobileAuth, requireOwnerAppAccess, requireSuperAdmin, async (req, res) => {
  res.json(await shiftService.reopenShift(req.mobileSession!.tenantId, req.mobileSession!.employeeId, String(req.params.id)));
});

// Posters tab: the website's products at their website price + the store URL (the storefront draws the PNG).
// "New sale" notifications — Super Admins only (services/sale-notification-service.ts). The endpoint
// identifies this browser install, so the app can show whether THIS phone is switched on.
// Any employee may switch notifications on (Customer Order Requests notify salespeople and
// storekeepers); new-SALE notifications still only ever go to Super Admins — filtered when sent.
mobileRouter.get("/push/sales", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const endpoint = typeof req.query.endpoint === "string" ? req.query.endpoint : undefined;
  res.json(await getSalePushStatus(req.mobileSession!, endpoint));
});

mobileRouter.post("/push/sales/subscribe", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await saveSalePushSubscription(req.mobileSession!, req.body, req.get("user-agent")));
});

mobileRouter.post("/push/sales/unsubscribe", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await removeSalePushSubscription(req.mobileSession!, req.body));
});

mobileRouter.post("/push/sales/test", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await sendTestSalePush(req.mobileSession!, req.body));
});

mobileRouter.get("/posters/products", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await listPosterProducts(req.mobileSession!.tenantId, req.query));
});

mobileRouter.get("/products", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const session = req.mobileSession!;
  const result = await mobileInventoryService.listProducts(session.tenantId, {
    includeAll: req.query.includeAll === "1",
    seesRawMaterials: session.isSuperAdmin || ["purchases", "local_credit_purchases"].some((module) => session.permissions?.[module]?.includes("view")),
  });
  res.json(result);
});

// Catalog + stock management — see mobile-products-service.ts. Same module/action pairs DESKTOP's
// own product-service.ts / category-service.ts / inventory-service.ts check.
mobileRouter.get("/categories", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileProductsService.listCategories(req.mobileSession!.tenantId);
  res.json(result);
});

mobileRouter.post("/categories", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("categories", "create"), async (req, res) => {
  const result = await mobileProductsService.createCategory(req.mobileSession!.tenantId, req.body);
  res.status(201).json(result);
});

/** Add Product: search the shared product catalogue (lib/product-catalogue.ts) to fill the form. */
mobileRouter.get("/catalogue/search", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("products", "create"), async (req, res) => {
  const query = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : "";
  res.json(await searchProductCatalogue(req.mobileSession!.tenantId, query));
});

mobileRouter.post("/products", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("products", "create"), async (req, res) => {
  const result = await mobileProductsService.createProduct(req.mobileSession!, req.body);
  res.status(201).json(result);
});

mobileRouter.get("/products/:id/edit", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("products", "edit"), async (req, res) => {
  const result = await mobileProductsService.getProductForEdit(req.mobileSession!.tenantId, req.params.id as string);
  res.json(result);
});

mobileRouter.put("/products/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("products", "edit"), async (req, res) => {
  const result = await mobileProductsService.updateProduct(req.mobileSession!, req.params.id as string, req.body);
  res.json(result);
});

mobileRouter.post("/products/:id/status", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("products", "edit"), async (req, res) => {
  const result = await mobileProductsService.setProductStatus(req.mobileSession!.tenantId, req.params.id as string, req.body);
  res.json(result);
});

// DESKTOP's stock_transfers.create — same grant its own Transfer action checks.
mobileRouter.post("/stock-transfers", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("stock_transfers", "create"), async (req, res) => {
  const result = await mobileProductsService.recordStockTransfer(req.mobileSession!, req.body);
  res.status(201).json(result);
});

// Goods Received (DESKTOP's stock receipts): inventory.view to read, inventory.edit to record — the
// service adds main_store.edit / stock_transfers.create per destination, like DESKTOP.
mobileRouter.get("/goods-received", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("inventory", "view"), async (req, res) => {
  res.json(await mobileGoodsReceivedService.listGoodsReceived(req.mobileSession!, req.query));
});

mobileRouter.get("/goods-received/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("inventory", "view"), async (req, res) => {
  res.json(await mobileGoodsReceivedService.getGoodsReceived(req.mobileSession!, String(req.params.id)));
});

// Read-only (the form's "Now → After"), so view is enough: a note sent for approval needs it too.
mobileRouter.post("/goods-received/preview", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("inventory", "view"), async (req, res) => {
  res.json(await mobileGoodsReceivedService.previewGoodsReceived(req.mobileSession!, req.body));
});

mobileRouter.post("/goods-received", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("inventory", "edit"), async (req, res) => {
  res.status(201).json(await mobileGoodsReceivedService.createGoodsReceived(req.mobileSession!, req.body));
});

// Goods Received approvals (custom profile "receiptApprovals"; goods-receipt-request-service.ts).
// Sending one needs only Goods Received access: no stock moves until a Super Admin approves.
mobileRouter.get("/goods-receipt-requests", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("inventory", "view"), async (req, res) => {
  res.json(await goodsReceiptRequestService.listGoodsReceiptRequests(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.query));
});
mobileRouter.get("/goods-receipt-requests/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("inventory", "view"), async (req, res) => {
  res.json(await goodsReceiptRequestService.getGoodsReceiptRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, String(req.params.id)));
});
mobileRouter.post("/goods-receipt-requests", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("inventory", "view"), async (req, res) => {
  res.status(201).json(await goodsReceiptRequestService.createGoodsReceiptRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.body));
});
mobileRouter.post("/goods-receipt-requests/:id/approve", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await goodsReceiptRequestService.approveGoodsReceiptRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, String(req.params.id)));
});
mobileRouter.post("/goods-receipt-requests/:id/reject", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await goodsReceiptRequestService.rejectGoodsReceiptRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, String(req.params.id), req.body));
});

mobileRouter.post("/stock-adjustments", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("inventory", "edit"), async (req, res) => {
  const result = await mobileProductsService.recordStockAdjustment(req.mobileSession!, req.body);
  res.status(201).json(result);
});

mobileRouter.get("/payment-methods", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileCheckoutService.listPaymentMethods(req.mobileSession!.tenantId);
  res.json(result);
});

// Only for whoever works with purchases (viewing, or recording one and opening it straight after);
// a role with none of these — a requisition-only role, a seller — reads none.
const requirePurchaseView = requireMobilePermissionAnyOf([
  ["purchases", "view"],
  ["local_credit_purchases", "view"],
  ["purchases", "create"],
  ["local_credit_purchases", "create"],
]);

mobileRouter.get("/purchases", requireMobileAuth, requireOwnerAppAccess, requirePurchaseView, async (req, res) => {
  const parsed = mobileSalesQuerySchema.parse(req.query);
  const result = await mobilePurchasesService.listPurchases(req.mobileSession!, parsed.locationId ?? null);
  res.json(result);
});

mobileRouter.get("/purchases/:id", requireMobileAuth, requireOwnerAppAccess, requirePurchaseView, async (req, res) => {
  const result = await mobilePurchasesService.getPurchase(req.mobileSession!, req.params.id as string);
  if (!result) {
    res.status(404).json({ error: "Purchase not found" });
    return;
  }
  res.json(result);
});

// Purchase lifecycle — see mobile-purchases-service.ts's write-actions section. Same
// purchases.create / purchases.edit grants DESKTOP's own purchase-service.ts checks. A
// local_credit_purchases role may only create and receive, and only local: the service enforces that.
mobileRouter.post("/purchases", requireMobileAuth, requireOwnerAppAccess, requireMobilePermissionAnyOf([["purchases", "create"], ["local_credit_purchases", "create"]]), async (req, res) => {
  const result = await mobilePurchasesService.createPurchase(req.mobileSession!, req.body);
  res.status(201).json(result);
});

mobileRouter.post("/purchases/:id/order", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("purchases", "edit"), async (req, res) => {
  const result = await mobilePurchasesService.markPurchaseOrdered(req.mobileSession!, req.params.id as string);
  res.json(result);
});

mobileRouter.post("/purchases/:id/cancel", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("purchases", "edit"), async (req, res) => {
  const result = await mobilePurchasesService.cancelPurchase(req.mobileSession!, req.params.id as string);
  res.json(result);
});

// Whoever records purchases receives them too, at their own storefront — the service checks which.
mobileRouter.post("/purchases/:id/receive", requireMobileAuth, requireOwnerAppAccess, requireMobilePermissionAnyOf([["purchases", "edit"], ["purchases", "create"], ["local_credit_purchases", "create"], ["local_credit_purchases", "edit"]]), async (req, res) => {
  const result = await mobilePurchasesService.receivePurchaseGoods(req.mobileSession!, req.params.id as string, req.body);
  res.json(result);
});

// A purchase credit note: some or all of one product off the purchase (same rules as DESKTOP).
mobileRouter.post("/purchases/:id/credit-notes", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("purchases", "edit"), async (req, res) => {
  res.json(await mobilePurchasesService.creditPurchaseLine(req.mobileSession!, req.params.id as string, req.body));
});

mobileRouter.post("/purchases/:id/payments", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("purchases", "edit"), async (req, res) => {
  const result = await mobilePurchasesService.recordPurchasePayment(req.mobileSession!, req.params.id as string, req.body);
  res.json(result);
});

// Purchase requisitions — same permission module as DESKTOP's Requisitions screen. "/pending-count"
// is declared before "/:id" so it isn't swallowed as an id.
const requisitionView = requireMobilePermission("purchase_requisitions", "view");
const requisitionApprove = requireMobilePermission("purchase_requisitions", "approve");

mobileRouter.get("/requisitions", requireMobileAuth, requireOwnerAppAccess, requisitionView, async (req, res) => {
  res.json(await mobileRequisitionsService.listRequisitions(req.mobileSession!));
});

mobileRouter.get("/requisitions/pending-count", requireMobileAuth, requireOwnerAppAccess, requisitionApprove, async (req, res) => {
  res.json(await mobileRequisitionsService.countPendingRequisitions(req.mobileSession!));
});

mobileRouter.get("/requisitions/:id", requireMobileAuth, requireOwnerAppAccess, requisitionView, async (req, res) => {
  res.json(await mobileRequisitionsService.getRequisition(req.mobileSession!, req.params.id as string));
});

mobileRouter.post(
  "/requisitions",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("purchase_requisitions", "create"),
  async (req, res) => {
    res.status(201).json(await mobileRequisitionsService.createRequisition(req.mobileSession!, req.body));
  },
);

// Edit / cancel: the requester or a Super Admin only (enforced in the service).
mobileRouter.put("/requisitions/:id", requireMobileAuth, requireOwnerAppAccess, requisitionView, async (req, res) => {
  res.json(await mobileRequisitionsService.updateRequisition(req.mobileSession!, req.params.id as string, req.body));
});

mobileRouter.post("/requisitions/:id/cancel", requireMobileAuth, requireOwnerAppAccess, requisitionView, async (req, res) => {
  res.json(await mobileRequisitionsService.cancelRequisition(req.mobileSession!, req.params.id as string));
});

mobileRouter.post("/requisitions/:id/reject", requireMobileAuth, requireOwnerAppAccess, requisitionApprove, async (req, res) => {
  res.json(await mobileRequisitionsService.rejectRequisition(req.mobileSession!, req.params.id as string, req.body));
});

mobileRouter.post("/requisitions/:id/link-item", requireMobileAuth, requireOwnerAppAccess, requisitionApprove, async (req, res) => {
  res.json(await mobileRequisitionsService.linkRequisitionItem(req.mobileSession!, req.params.id as string, req.body));
});

// Approving creates a purchase, so it needs purchases.create as well — same as DESKTOP.
mobileRouter.post(
  "/requisitions/:id/approve",
  requireMobileAuth,
  requireOwnerAppAccess,
  requisitionApprove,
  requireMobilePermission("purchases", "create"),
  async (req, res) => {
    res.json(await mobileRequisitionsService.approveRequisition(req.mobileSession!, req.params.id as string, req.body));
  },
);

mobileRouter.get("/expenses", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = mobileSalesQuerySchema.parse(req.query);
  const result = await mobileExpensesService.listExpenses(req.mobileSession!, parsed.locationId ?? null);
  res.json(result);
});

mobileRouter.get("/expenses/:id", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await mobileExpensesService.getExpense(req.mobileSession!, req.params.id as string));
});

// Expense writes — see mobile-expenses-service.ts. Same expenses.create/edit/delete and
// expense_categories.create grants DESKTOP checks; "delete" is always an archive.
mobileRouter.get("/expense-categories", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const result = await mobileExpensesService.listExpenseCategories(req.mobileSession!.tenantId);
  res.json(result);
});

mobileRouter.post(
  "/expense-categories",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireMobilePermission("expense_categories", "create"),
  async (req, res) => {
    const result = await mobileExpensesService.createExpenseCategory(req.mobileSession!.tenantId, req.body);
    res.status(201).json(result);
  },
);

mobileRouter.post("/expenses", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("expenses", "create"), async (req, res) => {
  const result = await mobileExpensesService.createExpense(req.mobileSession!, req.body);
  res.status(201).json(result);
});

mobileRouter.put("/expenses/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("expenses", "edit"), async (req, res) => {
  const result = await mobileExpensesService.updateExpense(req.mobileSession!, req.params.id as string, req.body);
  res.json(result);
});

// Custom profile feature "expenseApprovals" — the same Approvals → Approve that decides voids/returns.
mobileRouter.post("/expenses/:id/approve", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("approvals", "approve"), async (req, res) => {
  const paymentMessage = typeof req.body?.paymentMessage === "string" ? req.body.paymentMessage : undefined;
  res.json(await mobileExpensesService.decideExpense(req.mobileSession!, req.params.id as string, "approved", undefined, paymentMessage));
});

mobileRouter.post("/expenses/:id/reject", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("approvals", "approve"), async (req, res) => {
  const note = typeof req.body?.reason === "string" ? req.body.reason : undefined;
  res.json(await mobileExpensesService.decideExpense(req.mobileSession!, req.params.id as string, "rejected", note));
});

mobileRouter.post("/expenses/:id/archive", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("expenses", "delete"), async (req, res) => {
  const result = await mobileExpensesService.archiveExpense(req.mobileSession!, req.params.id as string);
  res.json(result);
});

mobileRouter.get("/stock-ledger", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = mobileStockLedgerQuerySchema.parse(req.query);
  const result = await mobileStockLedgerService.listStockMovements(
    req.mobileSession!.tenantId,
    parsed.locationId ?? null,
    parsed.productId ?? null,
    req.mobileSession!.isSuperAdmin ?? false,
  );
  res.json(result);
});

/** Same createShareLink DESKTOP's ShareModal calls (share-service.ts) — deviceId is a required field
 * on that schema only because requireDevice's own auth check needs it; createShareLink itself never
 * reads it, so a constant placeholder is fine here where requireMobileAuth is the real gate instead. */
/** The customer's phone/email for the Share sheet to pre-fill — never part of the public share page. */
mobileRouter.get("/share-recipient", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = mobileShareRecipientQuerySchema.parse(req.query);
  const result = await mobileShareRecipientService.getShareRecipient(req.mobileSession!.tenantId, parsed);
  res.json(result);
});

/** Today's USD → KES rate for purchase forms (lib/exchange-rates.ts); null when no rate is known yet. */
mobileRouter.get("/exchange-rate", requireMobileAuth, requireOwnerAppAccess, async (_req, res) => {
  res.json(await latestUsdRate());
});

mobileRouter.post("/share-links", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const parsed = mobileShareLinkSchema.parse(req.body);
  // Custom profile "superAdminExports": a customer statement is for a Super Admin only.
  if (parsed.entity === "customer_statement" && (await statementsBlocked(req.mobileSession!))) {
    throw new HttpError(403, STATEMENTS_BLOCKED);
  }
  const result = await createShareLink({
    tenantId: req.mobileSession!.tenantId,
    deviceId: "owner-app",
    entity: parsed.entity,
    entityId: parsed.entityId,
    includePreview: parsed.includePreview,
  });
  res.status(201).json(result);
});

// --- Working Hours lockout (Super Admin only — see requireSuperAdmin's own doc comment for why
// this is a hardcoded flag check rather than a normal module/action permission). ---

mobileRouter.get("/working-hours", requireMobileAuth, requireOwnerAppAccess, requireSuperAdmin, async (req, res) => {
  const result = await mobileWorkingHoursService.listWorkingHours(req.mobileSession!.tenantId);
  res.json(result);
});

mobileRouter.get("/working-hours/:locationId", requireMobileAuth, requireOwnerAppAccess, requireSuperAdmin, async (req, res) => {
  const result = await mobileWorkingHoursService.getWorkingHours(req.mobileSession!.tenantId, req.params.locationId as string);
  res.json(result);
});

mobileRouter.put("/working-hours/:locationId", requireMobileAuth, requireOwnerAppAccess, requireSuperAdmin, async (req, res) => {
  const result = await mobileWorkingHoursService.upsertWorkingHours(req.mobileSession!.tenantId, req.params.locationId as string, req.body);
  res.json(result);
});

mobileRouter.post(
  "/working-hours/:locationId/toggle-manual-lock",
  requireMobileAuth,
  requireOwnerAppAccess,
  requireSuperAdmin,
  async (req, res) => {
    const result = await mobileWorkingHoursService.toggleManualLock(req.mobileSession!.tenantId, req.params.locationId as string, req.body);
    res.json(result);
  },
);

// Settings — see mobile-settings-service.ts. Each section checks the same module DESKTOP's own screen
// does (business_profile / locations / payment_methods); reading needs any one of them.
mobileRouter.get("/settings", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const session = req.mobileSession!;
  const perms = session.permissions ?? {};
  const allowed = session.isSuperAdmin || ["business_profile", "locations", "payment_methods"].some((m) => (perms[m] ?? []).length > 0);
  if (!allowed) {
    res.status(403).json({ error: "Your account doesn't have access to settings — ask your Super Admin." });
    return;
  }
  const result = await mobileSettingsService.getSettings(session.tenantId);
  res.json(result);
});

mobileRouter.put("/settings/business-profile", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("business_profile", "edit"), async (req, res) => {
  const result = await mobileSettingsService.updateBusinessProfile(req.mobileSession!.tenantId, req.body);
  res.json(result);
});

mobileRouter.put("/settings/storefronts/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("locations", "edit"), async (req, res) => {
  const result = await mobileSettingsService.updateStorefrontDetails(req.mobileSession!.tenantId, req.params.id as string, req.body);
  res.json(result);
});

mobileRouter.post("/settings/payment-methods", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("payment_methods", "create"), async (req, res) => {
  const result = await mobileSettingsService.createPaymentMethod(req.mobileSession!.tenantId, req.body);
  res.status(201).json(result);
});

mobileRouter.patch("/settings/payment-methods/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("payment_methods", "edit"), async (req, res) => {
  const result = await mobileSettingsService.updatePaymentMethod(req.mobileSession!.tenantId, req.params.id as string, req.body);
  res.json(result);
});

// M-Pesa STK push from mobile Checkout — the exact same mpesa-service.ts functions DESKTOP's own
// /mpesa routes call (Till credentials never leave the server), with the tenant taken from the
// mobile session and deviceId "owner-app" recorded on the transaction. Gated by sales.create, the
// same grant as checkout itself. A branch-scoped cashier always pushes from their own storefront.
async function resolveStkLocation(tenantId: string, employeeId: string, requested: string | undefined): Promise<string> {
  return withTenantContext(tenantId, async (tx) => {
    const employee = await tx.employee.findUniqueOrThrow({ where: { id: employeeId }, select: { branchId: true } });
    return resolveMobileLocation(tx, tenantId, employee.branchId, requested);
  });
}

mobileRouter.get("/mpesa/configured", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "create"), async (req, res) => {
  const session = req.mobileSession!;
  const requested = typeof req.query.locationId === "string" && req.query.locationId ? req.query.locationId : undefined;
  const locationId = await resolveStkLocation(session.tenantId, session.employeeId, requested);
  const result = await mpesaService.isMpesaConfigured({ tenantId: session.tenantId, deviceId: OWNER_APP_DEVICE_ID, locationId });
  res.json(result);
});

// M-Pesa verification — same service as DESKTOP's /mpesa/verification routes.
function mobileMpesaActor(session: { tenantId: string; employeeId: string }): mpesaVerification.MpesaActor {
  return { tenantId: session.tenantId, employeeId: session.employeeId, deviceId: OWNER_APP_DEVICE_ID };
}

mobileRouter.get("/mpesa/verification/:locationId", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await mpesaVerification.getVerificationState(req.mobileSession!.tenantId, req.params.locationId as string));
});

mobileRouter.put("/mpesa/verification/:locationId", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("locations", "edit"), async (req, res) => {
  res.json(await mpesaVerification.saveVerificationMode(req.mobileSession!.tenantId, { ...req.body, locationId: req.params.locationId }));
});

mobileRouter.post("/mpesa/verification/:locationId/connect", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("locations", "edit"), async (req, res) => {
  res.json(await mpesaVerification.connectC2b(req.mobileSession!.tenantId, req.params.locationId as string));
});

mobileRouter.post("/mpesa/check-payment", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "create"), async (req, res) => {
  res.json(await mpesaVerification.checkPayment(req.mobileSession!.tenantId, req.body));
});

mobileRouter.post("/mpesa/verify", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "create"), async (req, res) => {
  res.json(await mpesaVerification.verifyCode(mobileMpesaActor(req.mobileSession!), req.body));
});

mobileRouter.post("/mpesa/attach", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "create"), async (req, res) => {
  res.json(await mpesaVerification.attachClaim(req.mobileSession!.tenantId, req.body));
});

// Verifying a sale's recorded code is open to anyone who can see sales; trying a DIFFERENT code is admin only.
mobileRouter.post("/mpesa/verify-sale", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "view"), async (req, res) => {
  const session = req.mobileSession!;
  const canReplaceCode = Boolean(session.isSuperAdmin) || (session.permissions?.approvals?.includes("approve") ?? false);
  res.json(await mpesaVerification.verifySaleCodeOnServer(mobileMpesaActor(session), req.body, { canReplaceCode }));
});

mobileRouter.post("/mpesa/stk-push", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "create"), async (req, res) => {
  const session = req.mobileSession!;
  const parsed = mobileStkPushSchema.parse(req.body);
  const locationId = await resolveStkLocation(session.tenantId, session.employeeId, parsed.locationId);
  const result = await mpesaService.requestStkPush({
    tenantId: session.tenantId,
    deviceId: OWNER_APP_DEVICE_ID,
    employeeId: session.employeeId,
    locationId,
    phone: parsed.phone,
    amountCents: parsed.amountCents,
  });
  res.status(201).json(result);
});

// Passive — polled while "waiting for the customer to enter their PIN". Never calls Safaricom.
mobileRouter.post("/mpesa/status", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "create"), async (req, res) => {
  const { checkoutRequestId } = mobileMpesaStatusSchema.parse(req.body);
  const result = await mpesaService.getMpesaStatus({ tenantId: req.mobileSession!.tenantId, deviceId: OWNER_APP_DEVICE_ID, checkoutRequestId });
  res.json(result);
});

// Manual "Check now" — actively re-queries Safaricom (throttled server-side), same as DESKTOP's.
mobileRouter.post("/mpesa/status/check", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "create"), async (req, res) => {
  const { checkoutRequestId } = mobileMpesaStatusSchema.parse(req.body);
  const result = await mpesaService.checkMpesaStatusManually({ tenantId: req.mobileSession!.tenantId, deviceId: OWNER_APP_DEVICE_ID, checkoutRequestId });
  res.json(result);
});

/** End-of-day cash-up (mobile-cashup-service.ts). Anyone who can sell (sales.create) gets THEIR OWN
 * cash-up; seeing everyone's, or another employee's, needs reports.view — the same grant the
 * dashboard's revenue figures need. A branch-scoped employee is always held to their own storefront. */
mobileRouter.get("/cash-up", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "create"), async (req, res) => {
  const session = req.mobileSession!;
  const canSeeAll = session.isSuperAdmin || (session.permissions?.["reports"] ?? []).includes("view");
  const { branchId } = await withTenantContext(session.tenantId, (tx) =>
    tx.employee.findUniqueOrThrow({ where: { id: session.employeeId }, select: { branchId: true } }),
  );
  const forcedEmployeeId = canSeeAll ? null : session.employeeId;
  const forcedLocationId = session.isSuperAdmin ? null : branchId;
  const result = await mobileCashUpService.getCashUp(session.tenantId, req.query, forcedEmployeeId, forcedLocationId);
  res.json(result);
});

/** Reports tab (mobile-reports-service.ts) — reports.view, same as DESKTOP's Inventory/Products
 * reports. A branch-scoped (non-Super-Admin) employee only ever sees their own storefront, DESKTOP's
 * resolveReportLocationScope rule. */
async function reportLocationScope(tenantId: string, employeeId: string, isSuperAdmin: boolean): Promise<string | null> {
  if (isSuperAdmin) return null;
  const { branchId } = await withTenantContext(tenantId, (tx) => tx.employee.findUniqueOrThrow({ where: { id: employeeId }, select: { branchId: true } }));
  return branchId;
}

mobileRouter.get("/reports/stock-value", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("reports", "view"), async (req, res) => {
  const session = req.mobileSession!;
  const scope = await reportLocationScope(session.tenantId, session.employeeId, session.isSuperAdmin ?? false);
  res.json(await mobileReportsService.getStockValueReport(session.tenantId, req.query, scope));
});

// A dropshipping store's supplier price changes — store-wide (prices aren't per branch).
mobileRouter.get("/reports/dropship-prices", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("reports", "view"), async (req, res) => {
  res.json(await getDropshipPriceReport(req.mobileSession!.tenantId, req.query));
});

mobileRouter.get("/reports/product-performance", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("reports", "view"), async (req, res) => {
  const session = req.mobileSession!;
  const scope = await reportLocationScope(session.tenantId, session.employeeId, session.isSuperAdmin ?? false);
  res.json(await mobileReportsService.getProductPerformanceReport(session.tenantId, req.query, scope));
});

// Customer / supplier edit — same customers.edit / suppliers.edit grants DESKTOP checks. Reading the
// full record needs the matching .view.
mobileRouter.get("/customers/:id/detail", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("customers", "view"), requireOwnCustomer, async (req, res) => {
  // Only someone who sees every customer may change who handles one.
  res.json(await mobileCustomersService.getCustomerDetail(req.mobileSession!.tenantId, req.params.id as string, (await ownCustomersOf(req.mobileSession!)) === null));
});

mobileRouter.put("/customers/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("customers", "edit"), requireOwnCustomer, async (req, res) => {
  res.json(await mobileCustomersService.updateCustomer(req.mobileSession!.tenantId, req.params.id as string, req.body, (await ownCustomersOf(req.mobileSession!)) === null));
});

mobileRouter.get("/suppliers/:id/detail", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("suppliers", "view"), async (req, res) => {
  await mobileSuppliersService.assertSupplierVisible(req.mobileSession!, req.params.id as string);
  res.json(await mobileSuppliersService.getSupplierDetail(req.mobileSession!.tenantId, req.params.id as string));
});

mobileRouter.put("/suppliers/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("suppliers", "edit"), async (req, res) => {
  const session = req.mobileSession!;
  await mobileSuppliersService.assertSupplierVisible(session, req.params.id as string);
  // Someone who can't see international suppliers can't make one either.
  const body = mobileSuppliersService.seesInternationalSuppliers(session) ? req.body : { ...req.body, supplierType: "local" };
  res.json(await mobileSuppliersService.updateSupplier(session.tenantId, req.params.id as string, body));
});

// Draft purchase edit (purchases.edit) and the cost lookup that pre-fills purchase lines — buying
// prices only for people who buy stock (purchases.create) or manage products (products.edit).
mobileRouter.put("/purchases/:id", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("purchases", "edit"), async (req, res) => {
  res.json(await mobilePurchasesService.updateDraftPurchase(req.mobileSession!, req.params.id as string, req.body));
});

mobileRouter.get("/products/costs", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const session = req.mobileSession!;
  const perms = session.permissions ?? {};
  const allowed = session.isSuperAdmin || (perms["purchases"] ?? []).includes("create") || (perms["products"] ?? []).includes("edit");
  if (!allowed) throw new HttpError(403, "You don't have access to buying prices.");
  res.json(await mobilePurchasesService.listProductCosts(session.tenantId));
});

// Subscriptions (DStv, GOtv...) — see mobile-subscriptions-service.ts. The same subscriptions permission
// module as DESKTOP's Subscriptions tab. "/suggestions" comes before "/:id" so it isn't read as an id.
const subscriptionView = requireMobilePermission("subscriptions", "view");

mobileRouter.get("/subscriptions", requireMobileAuth, requireOwnerAppAccess, subscriptionView, async (req, res) => {
  res.json(await mobileSubscriptionsService.listSubscriptions(req.mobileSession!));
});

mobileRouter.get("/subscriptions/suggestions", requireMobileAuth, requireOwnerAppAccess, subscriptionView, async (req, res) => {
  res.json(await mobileSubscriptionsService.listServiceSuggestions(req.mobileSession!));
});

mobileRouter.get("/subscriptions/:id", requireMobileAuth, requireOwnerAppAccess, subscriptionView, async (req, res) => {
  res.json(await mobileSubscriptionsService.getSubscription(req.mobileSession!, req.params.id as string));
});

mobileRouter.get("/subscriptions/:id/renewal-defaults", requireMobileAuth, requireOwnerAppAccess, subscriptionView, async (req, res) => {
  res.json(await mobileSubscriptionsService.getRenewalDefaults(req.mobileSession!, req.params.id as string));
});

mobileRouter.post("/subscriptions", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("subscriptions", "create"), async (req, res) => {
  res.status(201).json(await mobileSubscriptionsService.createSubscription(req.mobileSession!, req.body));
});

mobileRouter.post("/subscriptions/:id/renew", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("subscriptions", "create"), async (req, res) => {
  res.json(await mobileSubscriptionsService.renewSubscription(req.mobileSession!, req.params.id as string, req.body));
});

mobileRouter.post("/subscriptions/:id/status", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("subscriptions", "edit"), async (req, res) => {
  const status = req.body?.status === "active" ? "active" : "cancelled";
  res.json(await mobileSubscriptionsService.setSubscriptionStatus(req.mobileSession!, req.params.id as string, status));
});

mobileRouter.post("/subscriptions/:id/notices", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("subscriptions", "edit"), async (req, res) => {
  res.json(await mobileSubscriptionsService.recordNotice(req.mobileSession!, req.params.id as string, req.body));
});

// Credit notes — see mobile-credit-notes-service.ts. Seeing and issuing the document only needs
// sales.view: the stock and money were settled when the return was approved.
mobileRouter.get("/sales/:id/credit-notes", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "view"), async (req, res) => {
  res.json(await mobileCreditNotesService.listSaleCreditNotes(req.mobileSession!.tenantId, req.params.id as string));
});

mobileRouter.post("/returns/:id/credit-note", requireMobileAuth, requireOwnerAppAccess, requireMobilePermission("sales", "view"), async (req, res) => {
  res.json(await mobileCreditNotesService.issueCreditNote(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string));
});

// Customer Order Requests (custom profile "orderApprovals") — order-request-service.ts checks every
// permission itself, from the employee's live role.
// A customer's balance brought forward (balance-forward-service.ts checks Customers → Edit).
mobileRouter.post("/customers/:id/balance-forward", requireMobileAuth, requireOwnerAppAccess, requireOwnCustomer, async (req, res) => {
  const session = req.mobileSession!;
  res.status(201).json(await createBalanceForward(session.tenantId, session.employeeId, req.params.id as string, req.body));
});

mobileRouter.get("/order-requests", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.listOrderRequests(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.query));
});

mobileRouter.get("/order-requests/customer-balance", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.customerOrderBalance(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.query));
});

mobileRouter.get("/order-requests/attention", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.orderRequestAttention(req.mobileSession!.tenantId, req.mobileSession!.employeeId));
});

// Excel exports with full details (customer-export-service.ts): { fileName, base64 }.
mobileRouter.get("/exports/invoices", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await customerExportService.exportInvoices(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.query));
});
mobileRouter.get("/exports/debtors", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await customerExportService.exportDebtorsSheet(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.query));
});
mobileRouter.get("/exports/statement/:customerId", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await customerExportService.exportCustomerStatement(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.customerId as string));
});

// Order comments with @mentions (order-request-comment-service.ts). Declared before /:id.
mobileRouter.get("/order-requests/colleagues", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderCommentService.listColleagues(req.mobileSession!.tenantId));
});
mobileRouter.get("/order-requests/:id/comments", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderCommentService.listOrderComments(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string));
});
mobileRouter.post("/order-requests/:id/comments", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.status(201).json(await orderCommentService.addOrderComment(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body));
});

// The delivery note of an order still waiting for approval, before it exists.
mobileRouter.get("/order-requests/:id/delivery-note-preview", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.previewOrderDeliveryNote(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string));
});

mobileRouter.get("/order-requests/:id", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.getOrderRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string));
});

mobileRouter.post("/order-requests", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.status(201).json(await orderRequestService.createOrderRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.body));
});

mobileRouter.put("/order-requests/:id", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.updateOrderRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body));
});

mobileRouter.post("/order-requests/:id/approve", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.approveOrderRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string));
});

mobileRouter.post("/order-requests/:id/reject", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.rejectOrderRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body));
});

mobileRouter.post("/order-requests/:id/cancel", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.cancelOrderRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body));
});

mobileRouter.post("/order-requests/:id/refunded", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.markOrderRefunded(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body));
});

mobileRouter.post("/order-requests/:id/release", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.releaseOrderRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body));
});

mobileRouter.post("/order-requests/:id/deliver", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.deliverOrderRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string));
});

mobileRouter.post("/order-requests/:id/complete", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(await orderRequestService.completeOrderRequest(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string));
});

// Photos of the signed delivery note: body { image: data URL }.
mobileRouter.post("/order-requests/:id/proofs", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.status(201).json(await orderRequestService.addDeliveryProof(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.body));
});

mobileRouter.delete("/order-requests/:id/proofs/:proofId", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  res.json(
    await orderRequestService.removeDeliveryProof(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.params.proofId as string),
  );
});

mobileRouter.get("/order-requests/:id/proofs/:proofId", requireMobileAuth, requireOwnerAppAccess, async (req, res) => {
  const image = await orderRequestService.deliveryProofImage(req.mobileSession!.tenantId, req.mobileSession!.employeeId, req.params.id as string, req.params.proofId as string);
  res.setHeader("Cache-Control", "private, max-age=86400");
  res.type("image/jpeg").send(image);
});

// After Sales: the service checks live employee permissions and tenant membership too.
mobileRouter.get("/after-sales", requireMobileAuth, requireOwnerAppAccess, async (req,res)=>{res.json(await afterSalesService.listAfterSales(req.mobileSession!.tenantId,req.mobileSession!.employeeId));});
mobileRouter.get("/after-sales/lookups", requireMobileAuth, requireOwnerAppAccess, async (req,res)=>{res.json(await afterSalesService.afterSalesLookups(req.mobileSession!.tenantId,req.mobileSession!.employeeId));});
mobileRouter.post("/after-sales", requireMobileAuth, requireOwnerAppAccess, async (req,res)=>{res.status(201).json(await afterSalesService.saveAfterSales(req.mobileSession!.tenantId,req.mobileSession!.employeeId,req.body,true));});
mobileRouter.patch("/after-sales", requireMobileAuth, requireOwnerAppAccess, async (req,res)=>{res.json(await afterSalesService.saveAfterSales(req.mobileSession!.tenantId,req.mobileSession!.employeeId,req.body,false));});
mobileRouter.post("/after-sales/advance", requireMobileAuth, requireOwnerAppAccess, async (req,res)=>{res.json(await afterSalesService.advanceAfterSales(req.mobileSession!.tenantId,req.mobileSession!.employeeId,req.body));});
