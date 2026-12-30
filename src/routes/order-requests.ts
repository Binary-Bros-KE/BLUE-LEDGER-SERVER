import { Router } from "express";
import { z } from "zod";
import { requireDevice } from "../middleware/device-auth.js";
import { desktopDeviceLabel, logDesktopDecisionDevice } from "../lib/decision-device.js";
import * as shiftService from "../services/shift-service.js";
import { latestUsdRate } from "../lib/exchange-rates.js";
import { searchProductCatalogue } from "../lib/product-catalogue.js";
import { listRecentDecisions } from "../services/mobile-sale-adjustments-service.js";
import { rolePermissions } from "../lib/role-defaults.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { HttpError } from "../lib/http-error.js";
import { createBalanceForward } from "../services/balance-forward-service.js";
import { getCustomerBalanceHistoryForEmployee } from "../services/customer-balance-history-service.js";
import * as orderRequestService from "../services/order-request-service.js";
import * as orderCommentService from "../services/order-request-comment-service.js";
import * as customerExportService from "../services/customer-export-service.js";
import * as goodsReceiptRequestService from "../services/goods-receipt-request-service.js";
import { getSalesBreakdowns, getSalesReportOverview } from "../services/mobile-sales-report-service.js";
import { salesReportPeriodQuerySchema } from "../schemas/mobile.js";
import { getTeamDashboard, requireBusinessFigures } from "../services/team-dashboard-service.js";

/**
 * Customer Order Requests for DESKTOP (order-request-service.ts): the same steps the phone takes, with
 * the device's own credentials (requireDevice, as /sync) plus the employee signed in on it. Every
 * permission is checked in the service from that employee's live role. POST only, since device
 * credentials travel in the body.
 */
export const orderRequestsRouter = Router();
// Records which desktop made each approve/reject (lib/decision-device.ts).
orderRequestsRouter.use(logDesktopDecisionDevice);

const bodySchema = z.object({ employeeId: z.string().trim().min(1), id: z.string().trim().min(1).optional(), input: z.unknown().optional() });

function parse(body: unknown): { tenantId: string; employeeId: string; id: string; input: unknown } {
  const parsed = bodySchema.parse(body);
  return { tenantId: (body as { tenantId: string }).tenantId, employeeId: parsed.employeeId, id: parsed.id ?? "", input: parsed.input };
}

orderRequestsRouter.post("/list", requireDevice, async (req, res) => {
  const { tenantId, employeeId, input } = parse(req.body);
  res.json(await orderRequestService.listOrderRequests(tenantId, employeeId, input));
});

orderRequestsRouter.post("/attention", requireDevice, async (req, res) => {
  const { tenantId, employeeId } = parse(req.body);
  res.json(await orderRequestService.orderRequestAttention(tenantId, employeeId));
});

orderRequestsRouter.post("/customer-balance", requireDevice, async (req, res) => {
  const { tenantId, employeeId, input } = parse(req.body);
  res.json(await orderRequestService.customerOrderBalance(tenantId, employeeId, input));
});

// A customer's balance history for DESKTOP's customer window: `id` is the customer.
orderRequestsRouter.post("/customer-history", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await getCustomerBalanceHistoryForEmployee(tenantId, employeeId, id));
});

// DESKTOP's Adjust Balance on a customer (balance-forward-service.ts): `id` is the customer.
orderRequestsRouter.post("/balance-forward", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.status(201).json(await createBalanceForward(tenantId, employeeId, id, input));
});

orderRequestsRouter.post("/get", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await orderRequestService.getOrderRequest(tenantId, employeeId, id));
});

orderRequestsRouter.post("/delivery-note-preview", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await orderRequestService.previewOrderDeliveryNote(tenantId, employeeId, id));
});

orderRequestsRouter.post("/create", requireDevice, async (req, res) => {
  const { tenantId, employeeId, input } = parse(req.body);
  res.status(201).json(await orderRequestService.createOrderRequest(tenantId, employeeId, input));
});

orderRequestsRouter.post("/update", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.json(await orderRequestService.updateOrderRequest(tenantId, employeeId, id, input));
});

orderRequestsRouter.post("/approve", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await orderRequestService.approveOrderRequest(tenantId, employeeId, id));
});

orderRequestsRouter.post("/cancel", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.json(await orderRequestService.cancelOrderRequest(tenantId, employeeId, id, input));
});

orderRequestsRouter.post("/refunded", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.json(await orderRequestService.markOrderRefunded(tenantId, employeeId, id, input));
});

orderRequestsRouter.post("/reject", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.json(await orderRequestService.rejectOrderRequest(tenantId, employeeId, id, input));
});

orderRequestsRouter.post("/release", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.json(await orderRequestService.releaseOrderRequest(tenantId, employeeId, id, input));
});

orderRequestsRouter.post("/deliver", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await orderRequestService.deliverOrderRequest(tenantId, employeeId, id));
});

// Photos of the signed delivery note. add: input { image: data URL }; remove/image: input { proofId }.
// Excel exports for DESKTOP (customer-export-service.ts); `id` is the customer for a statement.
orderRequestsRouter.post("/exports/invoices", requireDevice, async (req, res) => {
  const { tenantId, employeeId, input } = parse(req.body);
  res.json(await customerExportService.exportInvoices(tenantId, employeeId, input));
});
orderRequestsRouter.post("/exports/debtors", requireDevice, async (req, res) => {
  const { tenantId, employeeId, input } = parse(req.body);
  res.json(await customerExportService.exportDebtorsSheet(tenantId, employeeId, input));
});
orderRequestsRouter.post("/exports/statement", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await customerExportService.exportCustomerStatement(tenantId, employeeId, id));
});

// Order comments for DESKTOP (order-request-comment-service.ts): `id` is the order.
orderRequestsRouter.post("/comments/list", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await orderCommentService.listOrderComments(tenantId, employeeId, id));
});
orderRequestsRouter.post("/comments/add", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.status(201).json(await orderCommentService.addOrderComment(tenantId, employeeId, id, input));
});
orderRequestsRouter.post("/colleagues", requireDevice, async (req, res) => {
  const { tenantId } = parse(req.body);
  res.json(await orderCommentService.listColleagues(tenantId));
});

orderRequestsRouter.post("/proofs/add", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.status(201).json(await orderRequestService.addDeliveryProof(tenantId, employeeId, id, input));
});

orderRequestsRouter.post("/proofs/remove", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.json(await orderRequestService.removeDeliveryProof(tenantId, employeeId, id, z.object({ proofId: z.string().min(1) }).parse(input).proofId));
});

orderRequestsRouter.post("/proofs/image", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  const image = await orderRequestService.deliveryProofImage(tenantId, employeeId, id, z.object({ proofId: z.string().min(1) }).parse(input).proofId);
  res.json({ dataUrl: `data:image/jpeg;base64,${image.toString("base64")}` });
});

orderRequestsRouter.post("/complete", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await orderRequestService.completeOrderRequest(tenantId, employeeId, id));
});

/** DESKTOP's dashboard with salesOnApproval: the phone dashboard's figures (orders counted the day
 * they are approved, Money In, expenses) and its employee breakdown, for the period in `input`. */
// Goods Received approvals for DESKTOP (goods-receipt-request-service.ts); `id` is the request.
orderRequestsRouter.post("/receipt-requests/list", requireDevice, async (req, res) => {
  const { tenantId, employeeId, input } = parse(req.body);
  res.json(await goodsReceiptRequestService.listGoodsReceiptRequests(tenantId, employeeId, input));
});
orderRequestsRouter.post("/receipt-requests/create", requireDevice, async (req, res) => {
  const { tenantId, employeeId, input } = parse(req.body);
  res.status(201).json(await goodsReceiptRequestService.createGoodsReceiptRequest(tenantId, employeeId, input));
});
orderRequestsRouter.post("/receipt-requests/approve", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await goodsReceiptRequestService.approveGoodsReceiptRequest(tenantId, employeeId, id));
});
orderRequestsRouter.post("/receipt-requests/reject", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id, input } = parse(req.body);
  res.json(await goodsReceiptRequestService.rejectGoodsReceiptRequest(tenantId, employeeId, id, input));
});

/** Approvals → Approve (or a Super Admin), from the employee's live role. */
async function mayApprove(tenantId: string, employeeId: string): Promise<void> {
  await withTenantContext(tenantId, async (tx) => {
    const employee = await tx.employee.findFirst({ where: { id: employeeId, tenantId, status: "active" } });
    const role = employee?.roleId ? await tx.role.findUnique({ where: { id: employee.roleId } }) : null;
    if (role?.isSuperAdmin || rolePermissions(role?.permissionsJson, role?.roleName).approvals?.includes("approve")) return;
    throw new HttpError(403, "You don't have permission to see approval decisions");
  });
}

/** DESKTOP's Approvals "Recent Decisions" from the cloud (expenses and goods received included). */
orderRequestsRouter.post("/approvals/recent", requireDevice, async (req, res) => {
  const { tenantId, employeeId } = parse(req.body);
  await mayApprove(tenantId, employeeId);
  res.json(await listRecentDecisions(tenantId));
});

/** Today's USD → KES rate for DESKTOP's purchase forms (lib/exchange-rates.ts). */
orderRequestsRouter.post("/exchange-rate", requireDevice, async (_req, res) => {
  res.json(await latestUsdRate());
});

/** DESKTOP's product form: search the shared product catalogue (lib/product-catalogue.ts). */
orderRequestsRouter.post("/catalogue/search", requireDevice, async (req, res) => {
  const { tenantId, input } = parse(req.body);
  res.json(await searchProductCatalogue(tenantId, z.object({ query: z.string().max(100) }).parse(input).query));
});

/** DESKTOP's dashboard for a custom role (team-dashboard-service.ts). */
orderRequestsRouter.post("/team-dashboard", requireDevice, async (req, res) => {
  const { tenantId, employeeId } = parse(req.body);
  res.json(await getTeamDashboard(tenantId, employeeId));
});

orderRequestsRouter.post("/dashboard", requireDevice, async (req, res) => {
  const { tenantId, employeeId, input } = parse(req.body);
  await requireBusinessFigures(tenantId, employeeId);
  const period = salesReportPeriodQuerySchema.parse(input);
  const [overview, breakdowns] = await Promise.all([getSalesReportOverview(tenantId, period), getSalesBreakdowns(tenantId, period)]);
  res.json({ overview, byEmployee: breakdowns.byEmployee });
});

/** DESKTOP checks this before creating, editing, duplicating or converting to an invoice locally. */
orderRequestsRouter.post("/may-invoice-directly", requireDevice, async (req, res) => {
  const { tenantId, employeeId } = parse(req.body);
  await orderRequestService.assertMayInvoiceDirectly(tenantId, employeeId);
  res.json({ ok: true });
});

// Shifts (custom profile "shiftTracking", services/shift-service.ts). A PC records them in its own
// database (offline too) and reports them here; the rest mirror the phone's /mobile/shifts routes.
orderRequestsRouter.post("/shifts/state", requireDevice, async (req, res) => {
  const { tenantId, employeeId } = parse(req.body);
  res.json(await shiftService.getMyShiftState(tenantId, employeeId));
});

orderRequestsRouter.post("/shifts/report", requireDevice, async (req, res) => {
  const { tenantId, input } = parse(req.body);
  res.json(await shiftService.reportShifts(tenantId, await desktopDeviceLabel(req.syncContext!.deviceId), input));
});

orderRequestsRouter.post("/shifts/list", requireDevice, async (req, res) => {
  const { tenantId, employeeId, input } = parse(req.body);
  res.json(await shiftService.listShifts(tenantId, employeeId, input ?? {}));
});

orderRequestsRouter.post("/shifts/get", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await shiftService.getShift(tenantId, employeeId, id));
});

orderRequestsRouter.post("/shifts/reopen", requireDevice, async (req, res) => {
  const { tenantId, employeeId, id } = parse(req.body);
  res.json(await shiftService.reopenShift(tenantId, employeeId, id));
});
