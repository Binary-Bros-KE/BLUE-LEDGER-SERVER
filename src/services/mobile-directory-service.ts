import { isCustomRole } from "./team-dashboard-service.js";
import { pricePerPeriodCents } from "../lib/subscription-wallet.js";
import { rolePermissions } from "../lib/role-defaults.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";

/** Employee directory + payslip history for the Owner App's Employees tab. Employee.roleId/
 * branchId and Salary.paymentMethodId are opaque strings (no real FK — same convention as every
 * other synced entity), resolved to display names via one-time maps, same pattern already used in
 * mobile-metrics-service.ts for Product/Customer references. */

export type MobileSessionInfo = {
  /** The signed-in employee's own id — lets the Employees tab tell "this is you" apart (own PIN
   * change allowed, own status/role change blocked — see mobile-employees-service.ts). */
  employeeId: string;
  employeeName: string;
  roleName: string | null;
  currency: string;
  /** Module -> allowed actions, same shape as DESKTOP's own PermissionsMap — lets APP gate its own
   * tabs/actions (Products/Checkout/Receipts and beyond) against the SAME permissions a Super Admin
   * already grants via DESKTOP's Roles & Permissions screen, no separate mobile-specific permission
   * UI needed. A module absent here means no access, same convention as DESKTOP. */
  afterSalesCrud: boolean;
  permissions: Record<string, string[]>;
  /** This employee's own assigned branch — null for a branch-less (Super Admin-style) employee.
   * Lets the Checkout tab resolve "which storefront am I selling from" automatically, with no picker:
   * mobile-checkout-service.ts already rejects a checkout whose locationId isn't this employee's own
   * branchId (no branch-less mobile-checkout path exists yet), so APP surfacing it up front avoids a
   * confusing round trip to the server just to find out. */
  branchId: string | null;
  branchName: string | null;
  /** Pre-fills the "Include storefront information" checkbox's initial value on a brand-new sale/
   * invoice/quotation — see Location["defaultIncludeBusinessInfo"]'s own doc comment. Null for a
   * branch-less employee (no storefront to read a default from); every mobile create form falls
   * back to true in that case, same as everywhere else this default is consulted. */
  defaultIncludeBusinessInfo: boolean | null;
  /** Tenant-wide tax defaults — Checkout's cart preview needs these (alongside each product's own
   * pricesTaxInclusive override, see MobileProductListItem) to compute the REAL tax-inclusive total
   * client-side, the same computeLineTax/resolveProductTaxConfig math mobile-checkout-service.ts
   * uses authoritatively at submit time. */
  vatRatePercent: number;
  pricesTaxInclusive: boolean;
  /** Tenant's Business Profile "Disable invoice edits" toggle — APP hides its Edit button on it;
   * mobile-invoices-service.ts's updateInvoice enforces it server-side regardless. */
  invoiceEditsDisabled: boolean;
  /** Tenant's admin "Invoice stock from Main Store" toggle — APP only shows its Storefront / Main Store
   * picker on invoices when true; mobile-invoices-service.ts enforces it server-side regardless. */
  invoiceStockFromMainStore: boolean;
  /** Tenant's admin "Social posters" toggle — APP only shows its Poster buttons when true;
   * mobile-posters-service.ts enforces it server-side regardless. */
  postersEnabled: boolean;
  /** Admin-set custom profiles (lib/custom-profiles.ts): the phone's own wording and behaviour. */
  customProfiles: string[];
  /** The tenant has an online store (a web_stores row) — APP shows its Online Orders screen only then;
   * /mobile/online-orders enforces it regardless. */
  onlineStore: boolean;
  /** Mark Point (lib/mark-point.ts): with strict on, APP's product and purchase forms fill one price from the other. */
  markPointEnabled: boolean;
  markPoint: number | null;
  markPointStrict: boolean;
  /** Server-authoritative — see Role.isSuperAdmin's own doc comment. Lets APP gate its Working Hours
   * tab (and any other Super-Admin-exclusive UI) without a name-based guess. */
  isSuperAdmin: boolean;
  /** What APP needs for the same overdue / short-balance warnings DESKTOP shows (lowercase, like
   * DESKTOP's cached license fields). Every employee sees the warnings; only a Super Admin pays. */
  billing: {
    licenseStatus: string;
    subscriptionType: string | null;
    nextDueDate: string | null;
    walletBalanceCents: number;
    pricePerPeriodCents: number | null;
  };
};

/** Backs the Owner App's sidebar footer (name + role) and gives every tab the tenant's currency
 * without each one needing its own round trip — a small, dedicated lookup rather than folding this
 * into the JWT payload itself, since a name/role/permission change should be reflected without
 * waiting for the 7-day token to be re-issued. */
export async function getMe(
  tenantId: string,
  employeeId: string,
): Promise<MobileSessionInfo> {
  const tenant = await prisma.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: {
      currency: true,
      vatRatePercent: true,
      pricesTaxInclusive: true,
      invoiceEditsDisabled: true,
      invoiceStockFromMainStore: true,
      postersEnabled: true,
      customProfiles: true,
      markPointEnabled: true,
      markPoint: true,
      markPointStrict: true,
    },
  });
  const [license, subscription, webStore] = await Promise.all([
    prisma.license.findUnique({
      where: { tenantId },
      select: { status: true },
    }),
    prisma.subscription.findUnique({ where: { tenantId } }),
    prisma.webStore.findUnique({ where: { tenantId }, select: { id: true } }),
  ]);
  const billing = {
    licenseStatus: (license?.status ?? "ACTIVE").toLowerCase(),
    subscriptionType: subscription?.subscriptionType.toLowerCase() ?? null,
    nextDueDate: subscription?.nextDueDate?.toISOString() ?? null,
    walletBalanceCents: subscription?.walletBalanceCents ?? 0,
    pricePerPeriodCents: subscription
      ? pricePerPeriodCents(subscription)
      : null,
  };
  return withTenantContext(tenantId, async (tx) => {
    const employee = await tx.employee.findUniqueOrThrow({
      where: { id: employeeId },
    });
    const role = employee.roleId
      ? await tx.role.findUnique({ where: { id: employee.roleId } })
      : null;
    const branch = employee.branchId
      ? await tx.location.findUnique({ where: { id: employee.branchId } })
      : null;
    return {
      employeeId: employee.id,
      employeeName: `${employee.firstName} ${employee.lastName}`.trim(),
      roleName: role?.roleName ?? null,
      currency: tenant.currency,
      afterSalesCrud: employee.afterSalesCrud,
      permissions: rolePermissions(role?.permissionsJson, role?.roleName),
      branchId: employee.branchId,
      branchName: branch?.locationName ?? null,
      defaultIncludeBusinessInfo: branch?.defaultIncludeBusinessInfo ?? null,
      vatRatePercent: tenant.vatRatePercent,
      pricesTaxInclusive: tenant.pricesTaxInclusive,
      invoiceEditsDisabled: tenant.invoiceEditsDisabled,
      invoiceStockFromMainStore: tenant.invoiceStockFromMainStore,
      postersEnabled: tenant.postersEnabled,
      customProfiles: tenant.customProfiles,
      onlineStore: webStore !== null,
      markPointEnabled: tenant.markPointEnabled,
      markPoint: tenant.markPoint,
      markPointStrict: tenant.markPointStrict,
      isSuperAdmin: role?.isSuperAdmin ?? false,
      customRole: isCustomRole(role),
      billing,
    };
  });
}

export type EmployeeSummary = {
  id: string;
  employeeCode: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  gender: string | null;
  dateOfBirth: string | null;
  phone: string | null;
  alternativePhone: string | null;
  email: string | null;
  department: string | null;
  jobTitle: string | null;
  hireDate: string | null;
  status: string;
  /** Raw ids alongside the display names — pre-fill the Employees tab's Edit Access sheet. */
  afterSalesCrud: boolean;
  roleId: string | null;
  branchId: string | null;
  roleName: string | null;
  /** Whether this employee's role is THE Super Admin role — APP hides Suspend/Edit Access on these
   * for a non-Super-Admin viewer (mobile-employees-service.ts rejects it server-side regardless). */
  isSuperAdmin: boolean;
  branchName: string | null;
};

/** Same scope as DESKTOP's Employees screen: a viewer assigned to a branch (Super Admins included)
 * only sees that branch's staff; a viewer with no branch sees everyone. */
export async function listEmployees(
  tenantId: string,
  viewerEmployeeId: string,
): Promise<EmployeeSummary[]> {
  return withTenantContext(tenantId, async (tx) => {
    const viewer = await tx.employee.findUniqueOrThrow({
      where: { id: viewerEmployeeId },
      select: { branchId: true, roleId: true },
    });
    // A Super Admin sees every employee, whatever branch they are on themselves.
    const viewerRole = viewer.roleId
      ? await tx.role.findUnique({ where: { id: viewer.roleId }, select: { isSuperAdmin: true } })
      : null;
    const branchScope = viewerRole?.isSuperAdmin ? null : viewer.branchId;
    const [employees, roles, locations] = await Promise.all([
      tx.employee.findMany({
        where: {
          tenantId,
          ...(branchScope ? { branchId: branchScope } : {}),
        },
        orderBy: { firstName: "asc" },
      }),
      tx.role.findMany({
        where: { tenantId },
        select: { id: true, roleName: true, isSuperAdmin: true },
      }),
      tx.location.findMany({
        where: { tenantId },
        select: { id: true, locationName: true },
      }),
    ]);

    const roleNameById = new Map(roles.map((r) => [r.id, r.roleName]));
    const superAdminRoleIds = new Set(
      roles.filter((r) => r.isSuperAdmin).map((r) => r.id),
    );
    const locationNameById = new Map(
      locations.map((l) => [l.id, l.locationName]),
    );

    return employees.map((e) => ({
      id: e.id,
      employeeCode: e.employeeCode,
      firstName: e.firstName,
      middleName: e.middleName,
      lastName: e.lastName,
      gender: e.gender,
      dateOfBirth: e.dateOfBirth,
      phone: e.phone,
      alternativePhone: e.alternativePhone,
      email: e.email,
      department: e.department,
      jobTitle: e.jobTitle,
      hireDate: e.hireDate,
      status: e.status,
      afterSalesCrud: e.afterSalesCrud,
      roleId: e.roleId,
      branchId: e.branchId,
      roleName: e.roleId ? (roleNameById.get(e.roleId) ?? null) : null,
      isSuperAdmin: e.roleId ? superAdminRoleIds.has(e.roleId) : false,
      branchName: e.branchId
        ? (locationNameById.get(e.branchId) ?? null)
        : null,
    }));
  });
}

export type SalaryLineItem = { name: string; amountCents: number };

export type SalarySummary = {
  id: string;
  payslipNumber: string;
  payPeriod: string;
  basicSalaryCents: number;
  allowances: SalaryLineItem[];
  deductions: SalaryLineItem[];
  allowancesCents: number;
  deductionsCents: number;
  netPayCents: number;
  paymentMethodName: string | null;
  paymentReference: string | null;
  status: string;
  notes: string | null;
  createdAt: string;
};

function asLineItems(value: unknown): SalaryLineItem[] {
  return Array.isArray(value) ? (value as SalaryLineItem[]) : [];
}

export async function getEmployeeSalaries(
  tenantId: string,
  employeeId: string,
): Promise<SalarySummary[]> {
  return withTenantContext(tenantId, async (tx) => {
    const [salaries, paymentMethods] = await Promise.all([
      tx.salary.findMany({
        where: { tenantId, employeeId },
        orderBy: { localCreatedAt: "desc" },
      }),
      tx.paymentMethod.findMany({
        where: { tenantId },
        select: { id: true, name: true },
      }),
    ]);

    const paymentMethodNameById = new Map(
      paymentMethods.map((p) => [p.id, p.name]),
    );

    return salaries.map((s) => ({
      id: s.id,
      payslipNumber: s.payslipNumber,
      payPeriod: s.payPeriod,
      basicSalaryCents: s.basicSalaryCents,
      allowances: asLineItems(s.allowancesJson),
      deductions: asLineItems(s.deductionsJson),
      allowancesCents: s.allowancesCents,
      deductionsCents: s.deductionsCents,
      netPayCents: s.netPayCents,
      paymentMethodName: s.paymentMethodId
        ? (paymentMethodNameById.get(s.paymentMethodId) ?? null)
        : null,
      paymentReference: s.paymentReference,
      status: s.status,
      notes: s.notes,
      createdAt: s.localCreatedAt.toISOString(),
    }));
  });
}
