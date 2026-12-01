/**
 * SERVER copy of DESKTOP's shared/lib/role-defaults.ts — the two MUST stay identical, so a role
 * means the same thing on a till and on the phone. Fills in permission modules added after a role
 * was saved, computed from what the role already has, every time a role is read for a mobile
 * session (middleware/mobile-auth.ts, /mobile/me).
 *
 * Read-time rather than written into Role.permissionsJson because roles sync from the tills: a
 * server-side rewrite would be overwritten by the next push from any device, and an explicit value
 * saved by an admin in Roles & Permissions (even an empty list) must always win — it does here,
 * since only an ABSENT key gets a default.
 */
export function withLaterModuleDefaults(permissions: Record<string, string[]>, roleName: string): Record<string, string[]> {
  return withOrderDefaults(withInternationalSuppliersDefault(withRequisitionsDefault(permissions), roleName), roleName);
}

/** Customer Order Requests (custom profile "orderApprovals"): a Cashier places requests and a
 * Storekeeper releases and delivers them; a Super Admin approves (and passes every check anyway).
 * Only an absent key gets a default, so unticking one in Roles & Permissions sticks. */
function withOrderDefaults(permissions: Record<string, string[]>, roleName: string): Record<string, string[]> {
  let result = permissions;
  if (result.order_requests === undefined) {
    result = { ...result, order_requests: /cashier/i.test(roleName) ? ["view", "create"] : [] };
  }
  if (result.order_fulfilment === undefined) {
    result = { ...result, order_fulfilment: /storekeeper/i.test(roleName) ? ["view", "edit"] : [] };
  }
  return result;
}

/** Whoever could already see suppliers keeps seeing all of them, except a Cashier: cashiers are local
 * only (client spec) even with Suppliers or Purchases ticked, unless an admin ticks this for them. */
function withInternationalSuppliersDefault(permissions: Record<string, string[]>, roleName: string): Record<string, string[]> {
  if (permissions.international_suppliers !== undefined) return permissions;
  const hadAccess = ["suppliers", "purchases", "reports"].some((module) => permissions[module]?.includes("view"));
  return { ...permissions, international_suppliers: hadAccess && !/cashier/i.test(roleName) ? ["view"] : [] };
}

function withRequisitionsDefault(permissions: Record<string, string[]>): Record<string, string[]> {
  if (permissions.purchase_requisitions !== undefined) return permissions;

  // Client spec: anybody can raise a requisition; only higher roles approve. "Can already approve
  // purchases" stands in for "higher role" (Manager by default — Super Admin passes every check anyway).
  const canApprovePurchases = permissions.purchases?.includes("approve") ?? false;
  return {
    ...permissions,
    purchase_requisitions: canApprovePurchases ? ["view", "create", "approve"] : ["view", "create"],
  };
}

/** Role.permissionsJson → a permissions map with later-module defaults applied. */
export function rolePermissions(permissionsJson: unknown, roleName: string | null | undefined): Record<string, string[]> {
  return withLaterModuleDefaults((permissionsJson as Record<string, string[]> | undefined | null) ?? {}, roleName ?? "");
}
