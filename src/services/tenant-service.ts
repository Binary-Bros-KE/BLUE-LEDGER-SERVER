import type { License, Location, Outlet, Subscription, Tenant } from "@prisma/client";
import type { AuthenticatedAccount } from "../middleware/auth.js";
import { HttpError, NotFoundError } from "../lib/http-error.js";
import { computeInitialNextDueDate, resolveBillingAnchorDate } from "../lib/billing-periods.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import { tenantCreateSchema, tenantUpdateSchema } from "../schemas/tenant.js";
import { applyProfileRoleDefaults, seedTenantDefaults } from "./tenant-defaults-service.js";

const WITH_RELATIONS = {
  include: { outlet: true, license: true, subscription: true },
} as const;
export type TenantWithRelations = Tenant & {
  outlet: Outlet;
  license: License | null;
  subscription: Subscription | null;
  locations: Location[];
  /** What has been PAID towards the one-time purchase price (payments with billingPeriod
   * "one-time"), so the dashboard can show whether a lifetime client's purchase is settled. */
  oneTimePaidCents: number;
};

/** PAID one-time-purchase payments per tenant, summed. */
async function oneTimePaidByTenant(tenantIds: string[]): Promise<Map<string, number>> {
  const rows = await prisma.subscriptionPayment.groupBy({
    by: ["tenantId"],
    where: { tenantId: { in: tenantIds }, billingPeriod: "one-time", status: "PAID" },
    _sum: { amountCents: true },
  });
  return new Map(rows.map((row) => [row.tenantId, row._sum.amountCents ?? 0]));
}

/** `locations` is a synced, Row-Level-Security-protected table (see tenant-context.ts) — its
 * policy requires the `app.tenant_id` session GUC, which ONLY ever gets set inside
 * withTenantContext. A bare `prisma.location.findMany(...)` from this Account/JWT-authenticated
 * admin connection would silently return ZERO rows regardless of what real data exists, since RLS
 * fails closed by design. Confirmed live: a tenant with a real, sync-confirmed storefront (visible
 * on a second desktop device) showed "no storefronts" in the admin dashboard until this was added. */
async function findTenantLocations(tenantId: string): Promise<Location[]> {
  return withTenantContext(tenantId, (tx) =>
    tx.location.findMany({ where: { tenantId }, orderBy: { locationName: "asc" } }),
  );
}

/** Derives a valid, unique-enough Postgres database name from a tenant's slug. Actually
 * provisioning this database (CREATE DATABASE + running the tenant-app schema's migrations) is a
 * separate, not-yet-built step — this registry only reserves the name up front so it's stable and
 * known before that provisioning work exists. */
function deriveDbName(slug: string): string {
  return `bl_tenant_${slug.replace(/-/g, "_")}`;
}

async function findTenantRow(id: string): Promise<TenantWithRelations | null> {
  const tenant = await prisma.tenant.findUnique({ where: { id }, ...WITH_RELATIONS });
  if (!tenant) return null;
  const [locations, oneTimePaid] = await Promise.all([findTenantLocations(id), oneTimePaidByTenant([id])]);
  return { ...tenant, locations, oneTimePaidCents: oneTimePaid.get(id) ?? 0 };
}

/** SUPER_ADMIN sees every client, across every outlet. A MARKETER only ever sees their own
 * outlet's — this is the actual security boundary, not just a UI filter. Outlet/license/subscription
 * are embedded so the dashboard can show everything about a tenant in one call.
 *
 * `locations` is deliberately left empty here, not fetched — the list view never shows per-tenant
 * storefront detail (only the detail page does, via getTenant/findTenantRow), and RLS means each
 * tenant's own locations would need its own separate withTenantContext-scoped query, one per row —
 * real cost for a value nothing on this page reads. */
export async function listTenants(actor: AuthenticatedAccount): Promise<TenantWithRelations[]> {
  const tenants =
    actor.role === "SUPER_ADMIN"
      ? await prisma.tenant.findMany({ orderBy: { createdAt: "desc" }, ...WITH_RELATIONS })
      : await prisma.tenant.findMany({
          where: { outletId: actor.outletId ?? "__no-outlet-assigned__" },
          orderBy: { createdAt: "desc" },
          ...WITH_RELATIONS,
        });
  const oneTimePaid = await oneTimePaidByTenant(tenants.map((tenant) => tenant.id));
  return tenants.map((tenant) => ({ ...tenant, locations: [], oneTimePaidCents: oneTimePaid.get(tenant.id) ?? 0 }));
}

/** Same boundary, per-record — a MARKETER fetching another outlet's tenant by id gets 404, not
 * 403, so it doesn't confirm the id even exists. */
export async function getTenant(id: string, actor: AuthenticatedAccount): Promise<TenantWithRelations> {
  const tenant = await findTenantRow(id);
  if (!tenant || (actor.role !== "SUPER_ADMIN" && tenant.outletId !== actor.outletId)) {
    throw new NotFoundError("Tenant not found");
  }
  return tenant;
}

/** Both roles can create — that's the MARKETER's actual job. Their outlet is always forced to
 * their own account's outlet, regardless of what the request body claims; only SUPER_ADMIN's
 * submitted outletId is trusted. Creates the Tenant, its TRIAL License, and its Subscription
 * together in one transaction — a tenant never exists without both. */
export async function createTenant(input: unknown, actor: AuthenticatedAccount): Promise<TenantWithRelations> {
  const parsed = tenantCreateSchema.parse(input);
  const outletId = actor.role === "SUPER_ADMIN" ? parsed.outletId : actor.outletId;
  if (!outletId) {
    throw new HttpError(400, "No outlet is assigned to your account — contact a super admin");
  }

  // The stored shape: monthly = MONTHLY at the monthly fee; yearly = LIFETIME with the one-time
  // price as priceCents and the recurring fee as the yearly maintenance fee (none = ONCE).
  const monthly = parsed.billing === "MONTHLY";
  const subscriptionType = monthly ? "MONTHLY" : "LIFETIME";
  const billingCycle = monthly ? "MONTHLY" : parsed.recurringFeeCents > 0 ? "YEARLY" : "ONCE";
  const priceCents = monthly ? parsed.recurringFeeCents : parsed.oneTimeFeeCents;
  const maintenanceFeeCents = !monthly && parsed.recurringFeeCents > 0 ? parsed.recurringFeeCents : null;

  // A trial tenant owes nothing until their trial actually ends — anchoring the first due date to
  // trialEndsAt (not the raw startDate) stops a brand-new trial showing as "due now". A yearly fee
  // falls on the onboarding anniversary by default (billing-periods.ts follows the due date's day).
  const billingAnchorDate = resolveBillingAnchorDate(parsed.startDate, parsed.trialEndsAt);
  const nextDueDate =
    parsed.nextDueDate ??
    computeInitialNextDueDate(
      billingAnchorDate,
      billingCycle,
      billingCycle === "YEARLY"
        ? { month: parsed.startDate.getMonth(), day: parsed.startDate.getDate(), year: parsed.startDate.getFullYear() + 1 }
        : undefined,
    );
  const hasMaintenance = maintenanceFeeCents !== null;
  const supportStatus = billingCycle === "ONCE" ? "LIFETIME" : "ACTIVE";

  const tenant = await prisma.$transaction(async (tx) => {
    const created = await tx.tenant.create({
      data: {
        name: parsed.name,
        slug: parsed.slug,
        outletId,
        businessType: parsed.businessType,
        timezone: parsed.timezone,
        currency: parsed.currency,
        ownerName: parsed.ownerName,
        contactEmail: parsed.contactEmail,
        contactPhone: parsed.contactPhone,
        notes: parsed.notes,
        dbName: deriveDbName(parsed.slug),
        maxBranches: parsed.maxBranches,
        maxUsers: parsed.maxUsers,
        maxDevices: parsed.maxDevices,
        ecommerceEnabled: parsed.ecommerceEnabled,
      },
    });

    await tx.license.create({
      data: { tenantId: created.id, status: parsed.trialEndsAt ? "TRIAL" : "ACTIVE", trialEndsAt: parsed.trialEndsAt },
    });

    await tx.subscription.create({
      data: {
        tenantId: created.id,
        subscriptionType,
        billingCycle,
        startDate: parsed.startDate,
        nextDueDate,
        priceCents,
        maintenanceFeeCents,
        maintenanceExpiry: hasMaintenance ? nextDueDate : null,
        supportExpiry: nextDueDate,
        supportStatus,
      },
    });

    return created;
  });

  // Starter roles, System Administrator, Main Store, first storefront, payment methods and expense
  // categories — so a mobile-only business can sign in without a desktop. Never fails the tenant
  // creation itself: loginMobile re-runs this (idempotent) if it did not complete here.
  try {
    await seedTenantDefaults(tenant.id, tenant.name);
  } catch (err) {
    console.error(`[tenants] Seeding defaults for tenant ${tenant.id} failed:`, err);
  }

  return getTenant(tenant.id, actor);
}

/** SUPER_ADMIN only — enforced by requireSuperAdmin at the route layer (routes/tenants.ts).
 * Core tenant profile fields only — see subscription-service.ts / license actions for the rest. */
export async function updateTenant(id: string, input: unknown): Promise<TenantWithRelations> {
  const parsed = tenantUpdateSchema.parse(input);
  const existing = await prisma.tenant.findUnique({ where: { id } });
  if (!existing) {
    throw new NotFoundError("Tenant not found");
  }
  await prisma.tenant.update({ where: { id }, data: parsed });
  // A custom profile just switched on brings its own built-in role defaults (lib/custom-profiles.ts).
  const switchedOn = (parsed.customProfiles ?? []).filter((code) => !existing.customProfiles.includes(code));
  if (switchedOn.length > 0) await applyProfileRoleDefaults(id, switchedOn);
  const updated = await findTenantRow(id);
  if (!updated) {
    throw new NotFoundError("Tenant not found");
  }
  return updated;
}

/** SUPER_ADMIN only — enforced by requireSuperAdmin at the route layer. */
export async function deleteTenant(id: string): Promise<void> {
  const existing = await prisma.tenant.findUnique({ where: { id } });
  if (!existing) {
    throw new NotFoundError("Tenant not found");
  }
  // License/Subscription/SubscriptionPayment/Device all reference this tenant with no cascade —
  // manual cleanup, same convention as the desktop app's own delete paths.
  await prisma.$transaction([
    prisma.subscriptionPayment.deleteMany({ where: { tenantId: id } }),
    prisma.subscriptionWalletEntry.deleteMany({ where: { tenantId: id } }),
    prisma.device.deleteMany({ where: { tenantId: id } }),
    prisma.subscription.deleteMany({ where: { tenantId: id } }),
    prisma.license.deleteMany({ where: { tenantId: id } }),
    // NOTE: this only removes the registry rows. It deliberately does not drop the tenant's actual
    // application database — that's a destructive, separate action for once provisioning exists.
    prisma.tenant.delete({ where: { id } }),
  ]);
}
