import { withTenantContext } from "../lib/tenant-context.js";
import { rolePermissions } from "../lib/role-defaults.js";
import { HttpError } from "../lib/http-error.js";
import { computeStockAlerts, type StockAlerts } from "./mobile-metrics-service.js";
import { orderRequestAttention, type OrderRequestAttention } from "./order-request-service.js";

/**
 * The dashboard for a custom role (one the business made itself, Role.isSystemRole false). Nobody can
 * predict what such a role covers, so every card is shown only when the role's own permissions open
 * that work, and it never carries business money figures (revenue, Money In, profit, debtors): those
 * stay with the built-in Super Admin / Manager dashboards (requireBusinessFigures). A card the role
 * can't see comes back null.
 */
export type TeamDashboard = {
  roleName: string;
  /** Repairs by stage, for someone who works After Sales. */
  afterSales: { received: number; repairing: number; repaired: number; returned: number } | null;
  /** Orders waiting on this person (Customer Order Requests businesses). */
  orders: OrderRequestAttention | null;
  /** Low and out-of-stock products, at their own branch when they have one. */
  stock: StockAlerts | null;
  /** Stock requests still waiting for a decision. */
  stockRequestsPending: number | null;
  /** Their own purchase requisitions. */
  requisitions: { pending: number; approved: number; rejected: number } | null;
  /** Their own expenses still waiting for approval, and ones turned down. */
  expenses: { pending: number; rejected: number } | null;
};

type Permissions = Record<string, string[]>;
const can = (permissions: Permissions, module: string, action = "view") => permissions[module]?.includes(action) ?? false;

/** Whether this employee is on a custom role (not Super Admin, not one of the built-in roles). */
export function isCustomRole(role: { isSystemRole: boolean; isSuperAdmin: boolean } | null): boolean {
  return Boolean(role) && !role!.isSystemRole && !role!.isSuperAdmin;
}

/** The business money figures (owner dashboard, sales report) are for the built-in roles only. */
export async function requireBusinessFigures(tenantId: string, employeeId: string): Promise<void> {
  const role = await withTenantContext(tenantId, async (tx) => {
    const employee = await tx.employee.findUnique({ where: { id: employeeId }, select: { roleId: true } });
    return employee?.roleId ? tx.role.findUnique({ where: { id: employee.roleId }, select: { isSystemRole: true, isSuperAdmin: true } }) : null;
  });
  if (isCustomRole(role)) throw new HttpError(403, "Your role doesn't see the business figures");
}

export async function getTeamDashboard(tenantId: string, employeeId: string): Promise<TeamDashboard> {
  const { employee, role } = await withTenantContext(tenantId, async (tx) => {
    const employee = await tx.employee.findUniqueOrThrow({ where: { id: employeeId } });
    const role = employee.roleId ? await tx.role.findUnique({ where: { id: employee.roleId } }) : null;
    return { employee, role };
  });
  const permissions: Permissions = rolePermissions(role?.permissionsJson, role?.roleName);
  const branchId = role?.isSuperAdmin ? null : employee.branchId;
  const ordersOn = ["order_requests", "order_fulfilment"].some((module) => (permissions[module]?.length ?? 0) > 0);

  const [cards, orders] = await Promise.all([
    withTenantContext(tenantId, async (tx) => {
      const afterSales = employee.afterSalesCrud
        ? await tx.afterSalesCase
            .groupBy({ by: ["status"], where: { tenantId }, _count: true })
            .then((rows) => {
              const count = (status: string) => rows.find((row) => row.status === status)?._count ?? 0;
              return { received: count("received"), repairing: count("repairing"), repaired: count("repaired"), returned: count("returned") };
            })
        : null;
      const stock = can(permissions, "inventory") || can(permissions, "products") ? await computeStockAlerts(tx, tenantId, branchId) : null;
      const stockRequestsPending = can(permissions, "stock_requests")
        ? await tx.stockRequest.count({ where: { tenantId, status: "pending", ...(branchId ? { storefrontId: branchId } : {}) } })
        : null;
      const requisitions = can(permissions, "purchase_requisitions")
        ? await tx.purchaseRequisition
            .groupBy({ by: ["status"], where: { tenantId, requestedBy: employeeId }, _count: true })
            .then((rows) => {
              const count = (status: string) => rows.find((row) => row.status === status)?._count ?? 0;
              return { pending: count("pending"), approved: count("approved"), rejected: count("rejected") };
            })
        : null;
      const expenses = can(permissions, "expenses")
        ? {
            pending: await tx.expense.count({ where: { tenantId, createdBy: employeeId, approvalStatus: "pending" } }),
            rejected: await tx.expense.count({ where: { tenantId, createdBy: employeeId, approvalStatus: "rejected" } }),
          }
        : null;
      return { afterSales, stock, stockRequestsPending, requisitions, expenses };
    }),
    ordersOn ? orderRequestAttention(tenantId, employeeId) : Promise.resolve(null),
  ]);

  return { roleName: role?.roleName ?? "", ...cards, orders };
}
