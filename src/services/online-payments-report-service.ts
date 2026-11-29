import { z } from "zod";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import { formatOrderNumber, refundDueOf } from "./shop-order-service.js";

/**
 * Online payments report (POS → Website Manager → Online Payments): every payment a customer started
 * on the website — M-Pesa prompts and Pesapal checkouts — with what happened and whether it reached
 * its order, so the shop can match its till / Pesapal statements against its orders. Plus every order
 * that still owes the customer money back.
 */

export const onlinePaymentsReportSchema = z.object({
  /** ISO instants — the POS turns local dates into them */
  from: z.string().datetime(),
  to: z.string().datetime(),
});

export type OnlinePaymentRow = {
  at: string;
  channel: "mpesa" | "pesapal";
  orderId: string;
  orderNumber: string | null;
  customerName: string | null;
  amountCents: number;
  /** pending · success · failed · cancelled · timeout · insufficient · wrong_pin · reversed · invalid */
  status: string;
  /** M-Pesa receipt / Pesapal confirmation code */
  reference: string | null;
  /** Pesapal: Visa / AirtelMoney…; M-Pesa: the paying phone (masked) */
  detail: string | null;
  /** written onto its order */
  credited: boolean;
};

export type OnlinePaymentsReport = {
  rows: OnlinePaymentRow[];
  totals: { receivedCents: number; creditedCents: number; pendingCount: number; failedCount: number; successCount: number };
  refundsDue: { orderId: string; orderNumber: string; customerName: string; status: string; refundDueCents: number }[];
};

function maskPhone(msisdn: string): string {
  const d = msisdn.replace(/\D/g, "");
  return d.length >= 9 ? `0${d.slice(-9, -6)} ••• ${d.slice(-3)}` : "•••";
}

export async function getOnlinePaymentsReport(tenantId: string, input: unknown): Promise<OnlinePaymentsReport> {
  const { from, to } = onlinePaymentsReportSchema.parse(input);
  const range = { gte: new Date(from), lt: new Date(to) };

  const [pushes, checkouts] = await Promise.all([
    prisma.mpesaTransaction.findMany({ where: { tenantId, onlineOrderId: { not: null }, createdAt: range }, orderBy: { createdAt: "desc" } }),
    prisma.pesapalOrderPayment.findMany({ where: { tenantId, createdAt: range }, orderBy: { createdAt: "desc" } }),
  ]);

  const orderIds = [...new Set([...pushes.map((p) => p.onlineOrderId!), ...checkouts.map((c) => c.onlineOrderId)])];
  const { orders, owing } = await withTenantContext(tenantId, async (tx) => ({
    orders: await tx.onlineOrder.findMany({ where: { id: { in: orderIds } }, select: { id: true, orderSeq: true, customerName: true } }),
    // Refund due can come from an order of any date — every order that has had money and isn't a sale.
    owing: await tx.onlineOrder.findMany({
      where: { linkedSaleId: null },
      select: { id: true, orderSeq: true, customerName: true, status: true, paymentsJson: true, historyJson: true },
    }),
  }));
  const byId = new Map(orders.map((o) => [o.id, o]));

  const rows: OnlinePaymentRow[] = [
    ...pushes.map((p) => ({
      at: p.createdAt.toISOString(),
      channel: "mpesa" as const,
      orderId: p.onlineOrderId!,
      amountCents: p.amountCents,
      status: p.status,
      reference: p.mpesaReceiptNumber,
      detail: maskPhone(p.phone),
      credited: p.appliedAt !== null,
    })),
    ...checkouts.map((c) => ({
      at: c.createdAt.toISOString(),
      channel: "pesapal" as const,
      orderId: c.onlineOrderId,
      amountCents: c.amountCents,
      status: c.status,
      reference: c.confirmationCode,
      detail: c.channel,
      credited: c.appliedAt !== null,
    })),
  ]
    .map((r) => {
      const order = byId.get(r.orderId);
      return { ...r, orderNumber: order ? formatOrderNumber(order.orderSeq) : null, customerName: order?.customerName ?? null };
    })
    .sort((a, b) => b.at.localeCompare(a.at));

  const success = rows.filter((r) => r.status === "success");
  return {
    rows,
    totals: {
      receivedCents: success.reduce((s, r) => s + r.amountCents, 0),
      creditedCents: success.filter((r) => r.credited).reduce((s, r) => s + r.amountCents, 0),
      successCount: success.length,
      pendingCount: rows.filter((r) => r.status === "pending").length,
      failedCount: rows.filter((r) => r.status !== "pending" && r.status !== "success").length,
    },
    refundsDue: owing
      .map((o) => ({ orderId: o.id, orderNumber: formatOrderNumber(o.orderSeq), customerName: o.customerName, status: o.status, refundDueCents: refundDueOf(o) }))
      .filter((o) => o.refundDueCents > 0)
      .sort((a, b) => b.refundDueCents - a.refundDueCents),
  };
}
