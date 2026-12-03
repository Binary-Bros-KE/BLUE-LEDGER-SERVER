import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { HttpError, NotFoundError } from "../lib/http-error.js";
import { rolePermissions } from "../lib/role-defaults.js";
import { withTenantContext } from "../lib/tenant-context.js";
import type { MobileSession } from "../middleware/mobile-auth.js";
import {
  goodsReceivedInputSchema,
  receiptApprovalsOn,
  recordGoodsReceivedInTx,
  validateGoodsReceivedInTx,
  type GoodsReceivedInput,
} from "./mobile-goods-received-service.js";
import { superAdminEmployees } from "./order-request-service.js";
import { notifyEmployees } from "./sale-notification-service.js";
import { notifyStockReceipts } from "./stock-transfer-notification-service.js";

/**
 * Goods Received approvals (custom profile feature "receiptApprovals"). Someone who isn't a Super Admin
 * sends a Goods Received note for approval: it is stored here and changes no stock. Every Super Admin
 * is told; approving records the real note (stock_receipts + stock_movements, exactly as the phone's
 * Goods Received does, received by the person who sent it) in the same transaction as the decision,
 * so it happens once however many people tap Approve. Rejecting needs a reason and changes nothing.
 * Phone routes /mobile/goods-receipt-requests*, DESKTOP device routes /order-requests/receipt-requests/*.
 */

export type GoodsReceiptRequestStatus = "pending" | "approved" | "rejected";

export type GoodsReceiptRequestItem = { productId: string; productName: string; sku: string; quantity: number };

export type GoodsReceiptRequest = {
  id: string;
  requestNumber: string;
  status: GoodsReceiptRequestStatus;
  destination: string;
  locationId: string;
  locationName: string;
  fromLocationId: string | null;
  fromLocationName: string | null;
  items: GoodsReceiptRequestItem[];
  totalQuantity: number;
  notes: string | null;
  requestedById: string;
  requestedByName: string;
  requestedAt: string;
  decidedByName: string | null;
  decidedAt: string | null;
  rejectReason: string | null;
  receiptId: string | null;
  /** The buttons to show this viewer. */
  actions: { approve: boolean; reject: boolean };
};

type Payload = { receiptKey: string; items: Array<{ productId: string; quantity: number }>; notes: string | null };
type Actor = { id: string; name: string; isSuperAdmin: boolean; branchId: string | null; mobileDeviceSequence: number | null; permissions: Record<string, string[]> };

async function loadActor(tx: Prisma.TransactionClient, tenantId: string, employeeId: string): Promise<Actor> {
  const employee = await tx.employee.findFirst({ where: { id: employeeId, tenantId, status: "active" } });
  if (!employee) throw new HttpError(403, "This account is no longer active");
  const role = employee.roleId ? await tx.role.findUnique({ where: { id: employee.roleId } }) : null;
  return {
    id: employee.id,
    name: `${employee.firstName} ${employee.lastName}`.trim(),
    isSuperAdmin: role?.isSuperAdmin ?? false,
    branchId: employee.branchId,
    mobileDeviceSequence: employee.mobileDeviceSequence,
    permissions: rolePermissions(role?.permissionsJson, role?.roleName),
  };
}

function sessionOf(tenantId: string, actor: Actor): MobileSession {
  return { tenantId, employeeId: actor.id, isSuperAdmin: actor.isSuperAdmin, permissions: actor.permissions };
}

async function requireFeature(tenantId: string): Promise<void> {
  if (!(await receiptApprovalsOn(tenantId))) throw new HttpError(400, "Goods Received approvals aren't switched on for this business");
}

async function nextRequestNumber(tx: Prisma.TransactionClient, tenantId: string): Promise<string> {
  const counter = await tx.mobileDocumentCounter.upsert({
    where: { tenantId_prefix: { tenantId, prefix: "GRQ" } },
    create: { tenantId, prefix: "GRQ", nextNumber: 2 },
    update: { nextNumber: { increment: 1 } },
  });
  return `GRQ-${String(counter.nextNumber - 1).padStart(4, "0")}`;
}

type Row = Prisma.GoodsReceiptRequestGetPayload<Record<string, never>>;

async function describe(tx: Prisma.TransactionClient, tenantId: string, viewer: Actor, rows: Row[]): Promise<GoodsReceiptRequest[]> {
  if (rows.length === 0) return [];
  const payloads = rows.map((row) => row.payload as unknown as Payload);
  const productIds = [...new Set(payloads.flatMap((p) => p.items.map((i) => i.productId)))];
  const employeeIds = [...new Set(rows.flatMap((row) => [row.requestedById, row.decidedById].filter((id): id is string => Boolean(id))))];
  const [locations, products, employees] = await Promise.all([
    tx.location.findMany({ where: { tenantId }, select: { id: true, locationName: true } }),
    tx.product.findMany({ where: { tenantId, id: { in: productIds } }, select: { id: true, name: true, sku: true } }),
    tx.employee.findMany({ where: { tenantId, id: { in: employeeIds } }, select: { id: true, firstName: true, lastName: true } }),
  ]);
  const locationName = new Map(locations.map((l) => [l.id, l.locationName]));
  const product = new Map(products.map((p) => [p.id, p]));
  const employeeName = new Map(employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]));
  return rows.map((row, index) => {
    const payload = payloads[index]!;
    const pending = row.status === "pending";
    return {
      id: row.id,
      requestNumber: row.requestNumber,
      status: row.status as GoodsReceiptRequestStatus,
      destination: row.destination,
      locationId: row.locationId,
      locationName: locationName.get(row.locationId) ?? "Unknown location",
      fromLocationId: row.fromLocationId,
      fromLocationName: row.fromLocationId ? (locationName.get(row.fromLocationId) ?? "Unknown location") : null,
      items: payload.items.map((item) => ({
        productId: item.productId,
        productName: product.get(item.productId)?.name ?? "Deleted product",
        sku: product.get(item.productId)?.sku ?? "",
        quantity: item.quantity,
      })),
      totalQuantity: payload.items.reduce((sum, item) => sum + item.quantity, 0),
      notes: payload.notes,
      requestedById: row.requestedById,
      requestedByName: employeeName.get(row.requestedById) ?? "—",
      requestedAt: row.requestedAt.toISOString(),
      decidedByName: row.decidedById ? (employeeName.get(row.decidedById) ?? "—") : null,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      rejectReason: row.rejectReason,
      receiptId: row.receiptId,
      actions: { approve: pending && viewer.isSuperAdmin, reject: pending && viewer.isSuperAdmin },
    };
  });
}

async function getInTx(tx: Prisma.TransactionClient, tenantId: string, viewer: Actor, id: string): Promise<GoodsReceiptRequest> {
  const row = await tx.goodsReceiptRequest.findFirst({ where: { id, tenantId } });
  if (!row || (!viewer.isSuperAdmin && row.requestedById !== viewer.id)) throw new NotFoundError("Goods Received note not found");
  return (await describe(tx, tenantId, viewer, [row]))[0]!;
}

/** Sends a Goods Received note for approval. `input` is the same body the Goods Received form sends
 * (its client-minted id makes a retry return the note already sent). */
export async function createGoodsReceiptRequest(tenantId: string, employeeId: string, input: unknown): Promise<GoodsReceiptRequest> {
  await requireFeature(tenantId);
  const parsed: GoodsReceivedInput = goodsReceivedInputSchema.parse(input);
  const id = `grq_${parsed.id.replace(/^sreceipt_/, "")}`;
  const now = new Date();

  const { request, admins, actorName } = await withTenantContext(tenantId, async (tx) => {
    const actor = await loadActor(tx, tenantId, employeeId);
    if (!actor.isSuperAdmin && !actor.permissions.inventory?.includes("view")) {
      throw new HttpError(403, "Your account doesn't have access to Goods Received — ask your Super Admin to grant it.");
    }
    const existing = await tx.goodsReceiptRequest.findFirst({ where: { id, tenantId } });
    if (existing) return { request: await getInTx(tx, tenantId, actor, id), admins: [] as string[], actorName: actor.name };

    // Only a storefront branch pins where stock goes and comes from; someone whose branch is the Main
    // Store (a Factory storekeeper) chooses, and the approving Super Admin checks it.
    const branch = actor.branchId ? await tx.location.findUnique({ where: { id: actor.branchId }, select: { locationType: true } }) : null;
    const storefrontBranch = branch && branch.locationType !== "distribution_center" && branch.locationType !== "warehouse" ? actor.branchId : null;
    const target = await validateGoodsReceivedInTx(tx, sessionOf(tenantId, actor), actor.isSuperAdmin ? null : storefrontBranch, parsed);
    const quantities = new Map<string, number>();
    for (const line of parsed.items) quantities.set(line.productId, (quantities.get(line.productId) ?? 0) + line.quantity);
    const payload: Payload = {
      receiptKey: parsed.id,
      items: [...quantities].map(([productId, quantity]) => ({ productId, quantity })),
      notes: parsed.notes || null,
    };
    await tx.goodsReceiptRequest.create({
      data: {
        id,
        tenantId,
        requestNumber: await nextRequestNumber(tx, tenantId),
        status: "pending",
        destination: target.destination,
        locationId: target.locationId,
        fromLocationId: target.fromLocationId,
        payload: payload as unknown as Prisma.InputJsonValue,
        requestedById: actor.id,
        requestedAt: now,
      },
    });
    const admins = (await superAdminEmployees(tx, tenantId)).filter((adminId) => adminId !== actor.id);
    return { request: await getInTx(tx, tenantId, actor, id), admins, actorName: actor.name };
  });

  if (admins.length > 0) {
    notifyEmployees(tenantId, admins, {
      title: `🟠 GOODS RECEIVED TO APPROVE · ${request.requestNumber}`,
      body: `${request.fromLocationName ? `${request.fromLocationName} → ` : "Into "}${request.locationName} · ${request.items.length} product${request.items.length === 1 ? "" : "s"}, ${request.totalQuantity} units · by ${actorName}`,
      tag: `goods-receipt-request-${request.id}`,
      url: "/?tab=goodsReceived",
    });
  }
  return request;
}

const listSchema = z.object({ status: z.enum(["pending", "approved", "rejected"]).optional() });

/** A Super Admin sees every note sent for approval; anyone else only the ones they sent. */
export async function listGoodsReceiptRequests(tenantId: string, employeeId: string, input: unknown): Promise<GoodsReceiptRequest[]> {
  const { status } = listSchema.parse(input ?? {});
  return withTenantContext(tenantId, async (tx) => {
    const viewer = await loadActor(tx, tenantId, employeeId);
    const rows = await tx.goodsReceiptRequest.findMany({
      where: { tenantId, ...(status ? { status } : {}), ...(viewer.isSuperAdmin ? {} : { requestedById: viewer.id }) },
      orderBy: { requestedAt: "desc" },
      take: 200,
    });
    return describe(tx, tenantId, viewer, rows);
  });
}

export async function getGoodsReceiptRequest(tenantId: string, employeeId: string, id: string): Promise<GoodsReceiptRequest> {
  return withTenantContext(tenantId, async (tx) => getInTx(tx, tenantId, await loadActor(tx, tenantId, employeeId), id));
}

/** Pending notes waiting on this viewer (the menu badge): a Super Admin's to decide. */
export async function goodsReceiptAttention(tenantId: string, employeeId: string): Promise<{ toApprove: number }> {
  if (!(await receiptApprovalsOn(tenantId))) return { toApprove: 0 };
  return withTenantContext(tenantId, async (tx) => {
    const viewer = await loadActor(tx, tenantId, employeeId);
    if (!viewer.isSuperAdmin) return { toApprove: 0 };
    return { toApprove: await tx.goodsReceiptRequest.count({ where: { tenantId, status: "pending" } }) };
  });
}

async function decide(tenantId: string, employeeId: string, id: string, decision: "approved" | "rejected", reason: string | null) {
  const now = new Date();
  const result = await withTenantContext(tenantId, async (tx) => {
    const approver = await loadActor(tx, tenantId, employeeId);
    if (!approver.isSuperAdmin) throw new HttpError(403, "Only a Super Admin approves Goods Received notes");
    const row = await tx.goodsReceiptRequest.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundError("Goods Received note not found");

    // One conditional update: whoever taps first decides, a second tap finds it already decided.
    const claimed = await tx.goodsReceiptRequest.updateMany({
      where: { id, tenantId, status: "pending" },
      data: { status: decision, decidedById: approver.id, decidedAt: now, rejectReason: reason },
    });
    if (claimed.count === 0) throw new HttpError(409, `This note was already ${row.status}. Refresh to see it.`);

    let receiptId: string | null = null;
    if (decision === "approved") {
      const requester = await tx.employee.findUniqueOrThrow({ where: { id: row.requestedById } });
      const payload = row.payload as unknown as Payload;
      const recorded = await recordGoodsReceivedInTx(
        tx,
        sessionOf(tenantId, approver),
        { employeeId: requester.id, branchScope: null, mobileDeviceSequence: requester.mobileDeviceSequence },
        {
          id: payload.receiptKey,
          destination: row.destination as GoodsReceivedInput["destination"],
          locationId: row.destination === "main_store" || row.destination === "main_store_return" ? null : row.locationId,
          fromLocationId: row.fromLocationId,
          notes: payload.notes,
          items: payload.items,
        },
      );
      receiptId = recorded.receiptId;
      await tx.goodsReceiptRequest.update({ where: { id }, data: { receiptId } });
    }
    return { request: await getInTx(tx, tenantId, approver, id), receiptId, approverName: approver.name };
  });

  const { request, receiptId, approverName } = result;
  if (receiptId) notifyStockReceipts(tenantId, [receiptId]);
  if (request.requestedById !== employeeId) {
    notifyEmployees(tenantId, [request.requestedById], {
      title: decision === "approved" ? `✅ GOODS RECEIVED APPROVED · ${request.requestNumber}` : `❌ GOODS RECEIVED REJECTED · ${request.requestNumber}`,
      body: decision === "approved" ? `Stock added at ${request.locationName} · approved by ${approverName}` : `${reason} · ${approverName}`,
      tag: `goods-receipt-request-${request.id}`,
      url: "/?tab=goodsReceived",
    });
  }
  return request;
}

export async function approveGoodsReceiptRequest(tenantId: string, employeeId: string, id: string): Promise<GoodsReceiptRequest> {
  return decide(tenantId, employeeId, id, "approved", null);
}

const rejectSchema = z.object({ reason: z.string().trim().min(1, "Give a reason for rejecting it").max(500) });

export async function rejectGoodsReceiptRequest(tenantId: string, employeeId: string, id: string, input: unknown): Promise<GoodsReceiptRequest> {
  const { reason } = rejectSchema.parse(input);
  return decide(tenantId, employeeId, id, "rejected", reason);
}
