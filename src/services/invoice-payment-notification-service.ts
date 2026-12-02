import { withTenantContext } from "../lib/tenant-context.js";
import type { InvoicePaymentNotice } from "../lib/invoice-payment-notices.js";
import { notifyEmployees, pushConfigured } from "./sale-notification-service.js";

/** Call only after the payment transaction commits. A push failure must never fail a payment. */
export function notifyInvoicePayments(tenantId: string, notices: InvoicePaymentNotice[]): void {
  if (!notices.length || !pushConfigured()) return;
  void withTenantContext(tenantId, async (tx) => {
    const [tenant, roles, sales] = await Promise.all([
      tx.tenant.findUnique({ where: { id: tenantId }, select: { currency: true } }),
      tx.role.findMany({ where: { tenantId, isSuperAdmin: true }, select: { id: true } }),
      tx.sale.findMany({ where: { tenantId, id: { in: [...new Set(notices.map((n) => n.saleId))] }, invoiceNumber: { not: null }, customerId: { not: null } }, select: { id: true, invoiceNumber: true, customerId: true } }),
    ]);
    if (!tenant || !sales.length || !roles.length) return;
    const [admins, customers, orders] = await Promise.all([
      tx.employee.findMany({ where: { tenantId, status: "active", roleId: { in: roles.map((r) => r.id) } }, select: { id: true } }),
      tx.customer.findMany({ where: { tenantId, id: { in: sales.flatMap((s) => s.customerId ? [s.customerId] : []) } }, select: { id: true, name: true } }),
      tx.orderRequest.findMany({ where: { tenantId, saleId: { in: sales.map((s) => s.id) } }, select: { id: true, saleId: true } }),
    ]);
    const seen = new Set<string>();
    for (const { saleId, payment } of notices) {
      const key = saleId + ":" + payment.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const sale = sales.find((s) => s.id === saleId);
      if (!sale) continue;
      const customer = customers.find((c) => c.id === sale.customerId);
      const order = orders.find((o) => o.saleId === saleId);
      const amount = tenant.currency + " " + (payment.amountCents / 100).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      notifyEmployees(tenantId, admins.filter((a) => a.id !== payment.receivedBy).map((a) => a.id), {
        title: "💰 " + sale.invoiceNumber,
        body: ["PAYMENT RECEIVED", customer?.name ?? "Customer", amount, payment.paymentMethodName, payment.reference, payment.receivedByName ? "by " + payment.receivedByName : null].filter(Boolean).join(" · "),
        tag: "invoice-payment-" + saleId + "-" + payment.id,
        url: order ? "/?tab=order-requests&order=" + encodeURIComponent(order.id) : "/?tab=invoices",
      });
    }
  }).catch((err) => console.error("[push] invoice payment notify failed", err instanceof Error ? err.message : err));
}
