import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../lib/http-error.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { getOrderRequest } from "./order-request-service.js";
import { notifyEmployees } from "./sale-notification-service.js";

/**
 * Comments on a Customer Order Request, for sorting out a misunderstanding on the order itself. Anyone
 * who can open the order reads and writes them; `@` tags any active colleague, who is told and may
 * then open that one order (OrderRequest.mentionedIds, checked in order-request-service.ts visibleTo).
 * Everyone already in the conversation (who placed it, earlier commenters, earlier tagged people)
 * hears about a new comment too. Comments are never edited or deleted, so the thread is a record.
 */

export type OrderComment = {
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  mentioned: Array<{ id: string; name: string }>;
  createdAt: string;
};

export type Colleague = { id: string; name: string; roleName: string | null };

const addSchema = z.object({
  /** Client-minted once per comment, so a retry never posts it twice. */
  id: z.string().trim().min(8).max(80).optional(),
  body: z.string().trim().min(1, "Write a comment").max(2000),
  mentionedIds: z.array(z.string().trim().min(1)).max(20).optional().default([]),
});

const fullName = (e: { firstName: string; lastName: string }) => `${e.firstName} ${e.lastName}`.trim();

export async function listOrderComments(tenantId: string, employeeId: string, orderId: string): Promise<OrderComment[]> {
  await getOrderRequest(tenantId, employeeId, orderId); // throws "not found" for someone who can't open it
  return withTenantContext(tenantId, async (tx) => {
    const rows = await tx.orderRequestComment.findMany({ where: { tenantId, orderRequestId: orderId }, orderBy: { createdAt: "asc" } });
    const ids = [...new Set(rows.flatMap((row) => [row.authorId, ...row.mentionedIds]))];
    const people = await tx.employee.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, firstName: true, lastName: true } });
    const name = new Map(people.map((p) => [p.id, fullName(p)]));
    return rows.map((row) => ({
      id: row.id,
      authorId: row.authorId,
      authorName: name.get(row.authorId) ?? "—",
      body: row.body,
      mentioned: row.mentionedIds.map((id) => ({ id, name: name.get(id) ?? "—" })),
      createdAt: row.createdAt.toISOString(),
    }));
  });
}

/** Every active colleague, for the @ list ("tag any workmate to help"). */
export async function listColleagues(tenantId: string): Promise<Colleague[]> {
  return withTenantContext(tenantId, async (tx) => {
    const [employees, roles] = await Promise.all([
      tx.employee.findMany({ where: { tenantId, status: "active" }, select: { id: true, firstName: true, lastName: true, roleId: true }, orderBy: { firstName: "asc" } }),
      tx.role.findMany({ where: { tenantId }, select: { id: true, roleName: true } }),
    ]);
    const roleName = new Map(roles.map((r) => [r.id, r.roleName]));
    return employees.map((e) => ({ id: e.id, name: fullName(e), roleName: e.roleId ? (roleName.get(e.roleId) ?? null) : null }));
  });
}

export async function addOrderComment(tenantId: string, employeeId: string, orderId: string, input: unknown): Promise<OrderComment[]> {
  const parsed = addSchema.parse(input);
  const order = await getOrderRequest(tenantId, employeeId, orderId); // access check
  const commentId = parsed.id ? `ocomment_${parsed.id.replace(/^ocomment_/, "")}` : `ocomment_${randomUUID()}`;

  const outcome = await withTenantContext(tenantId, async (tx) => {
    if (await tx.orderRequestComment.findUnique({ where: { id: commentId }, select: { id: true } })) return null; // a retry
    const author = await tx.employee.findFirst({ where: { id: employeeId, tenantId, status: "active" }, select: { id: true, firstName: true, lastName: true } });
    if (!author) throw new HttpError(403, "This account is no longer active");
    const mentioned = parsed.mentionedIds.length
      ? await tx.employee.findMany({ where: { tenantId, status: "active", id: { in: [...new Set(parsed.mentionedIds)] } }, select: { id: true } })
      : [];
    const mentionedIds = mentioned.map((m) => m.id).filter((id) => id !== employeeId);
    const row = await tx.orderRequest.findFirstOrThrow({ where: { id: orderId, tenantId }, select: { requestedById: true, mentionedIds: true } });
    const earlier = await tx.orderRequestComment.findMany({ where: { tenantId, orderRequestId: orderId }, select: { authorId: true } });

    await tx.orderRequestComment.create({ data: { id: commentId, tenantId, orderRequestId: orderId, authorId: employeeId, body: parsed.body, mentionedIds } });
    if (mentionedIds.some((id) => !row.mentionedIds.includes(id))) {
      await tx.orderRequest.update({ where: { id: orderId }, data: { mentionedIds: [...new Set([...row.mentionedIds, ...mentionedIds])] } });
    }
    const conversation = [...new Set([row.requestedById, ...row.mentionedIds, ...earlier.map((c) => c.authorId)])].filter(
      (id) => id !== employeeId && !mentionedIds.includes(id),
    );
    return { authorName: fullName(author), mentionedIds, conversation };
  });

  if (outcome) {
    const preview = parsed.body.length > 90 ? `${parsed.body.slice(0, 87)}…` : parsed.body;
    // The message itself leads, so a collapsed notification shows what was said; the order comes after.
    const about = `${order.requestNumber} · ${order.customerName}`;
    const url = `/?tab=order-requests&order=${encodeURIComponent(orderId)}&view=comments`;
    if (outcome.mentionedIds.length > 0) {
      notifyEmployees(tenantId, outcome.mentionedIds, {
        title: `💬 ${outcome.authorName} tagged you`,
        body: `${preview}\n${about}`,
        tag: `order-comment-${commentId}`,
        url,
      });
    }
    if (outcome.conversation.length > 0) {
      notifyEmployees(tenantId, outcome.conversation, {
        title: `💬 ${outcome.authorName} commented`,
        body: `${preview}\n${about}`,
        tag: `order-comment-${commentId}`,
        url,
      });
    }
  }
  return listOrderComments(tenantId, employeeId, orderId);
}
