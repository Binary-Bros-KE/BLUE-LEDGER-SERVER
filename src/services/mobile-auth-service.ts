import { HttpError, NotFoundError } from "../lib/http-error.js";
import { assertLicenseUsable } from "../lib/license-guard.js";
import { verifySecret } from "../lib/password-hash.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { signMobileToken } from "../middleware/mobile-auth.js";
import { prisma } from "../prisma.js";
import { mobileLoginSchema } from "../schemas/mobile.js";
import { seedTenantDefaults } from "./tenant-defaults-service.js";

/** Mirrors DESKTOP's own auth-service.ts numbers exactly (MAX_FAILED_ATTEMPTS/LOCKOUT_MINUTES) —
 * see MobileLoginAttempt's own schema comment for why this is a dedicated server-side counter
 * rather than reusing Employee's local-only lockout fields. */
const MAX_FAILED_ATTEMPTS = 10;
const LOCKOUT_MINUTES = 15;

async function recordFailedAttempt(tenantId: string, employeeCode: string): Promise<void> {
  await withTenantContext(tenantId, async (tx) => {
    const existing = await tx.mobileLoginAttempt.findUnique({
      where: { tenantId_employeeCode: { tenantId, employeeCode } },
    });
    const nextAttempts = (existing?.failedAttempts ?? 0) + 1;
    const lockedUntil = nextAttempts >= MAX_FAILED_ATTEMPTS ? new Date(Date.now() + LOCKOUT_MINUTES * 60_000) : null;
    await tx.mobileLoginAttempt.upsert({
      where: { tenantId_employeeCode: { tenantId, employeeCode } },
      create: { tenantId, employeeCode, failedAttempts: nextAttempts, lockedUntil },
      update: { failedAttempts: nextAttempts, lockedUntil },
    });
  });
}

async function resetFailedAttempts(tenantId: string, employeeCode: string): Promise<void> {
  await withTenantContext(tenantId, (tx) =>
    tx.mobileLoginAttempt.upsert({
      where: { tenantId_employeeCode: { tenantId, employeeCode } },
      create: { tenantId, employeeCode, failedAttempts: 0, lockedUntil: null },
      update: { failedAttempts: 0, lockedUntil: null },
    }),
  );
}

export type MobileLoginResult = { token: string };

/** Owner App login — the same employeeCode + PIN an employee already uses on the DESKTOP POS,
 * resolved to a tenant via licenseKey (same credential DESKTOP's own activation already uses, no
 * separate Blue Ledger Account involved). Read-only from here on: this never creates a Device row
 * or consumes the tenant's device quota — see mobile-auth.ts's MobileSession for why this is a
 * categorically different session type. */
export async function loginMobile(input: unknown): Promise<MobileLoginResult> {
  const parsed = mobileLoginSchema.parse(input);
  // Lowercased once and reused as the MobileLoginAttempt key — "emp-001" and "EMP-001" must share
  // the same lockout bucket, or varying case would let someone dodge the attempt counter entirely.
  const employeeCodeKey = parsed.employeeCode.toLowerCase();

  const license = await prisma.license.findUnique({ where: { licenseKey: parsed.licenseKey } });
  if (!license) {
    throw new NotFoundError("Invalid license key");
  }
  assertLicenseUsable(license);
  const { tenantId } = license;

  // A tenant with no employees at all has never been set up (created before tenant creation seeded
  // its defaults, or that seeding failed) — set it up now so the System Administrator can sign in
  // without a desktop. Idempotent; a no-op for every tenant that already has anyone.
  const employeeCount = await withTenantContext(tenantId, (tx) => tx.employee.count({ where: { tenantId } }));
  if (employeeCount === 0) {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true } });
    await seedTenantDefaults(tenantId, tenant.name);
  }

  const lockState = await withTenantContext(tenantId, (tx) =>
    tx.mobileLoginAttempt.findUnique({ where: { tenantId_employeeCode: { tenantId, employeeCode: employeeCodeKey } } }),
  );
  if (lockState?.lockedUntil && lockState.lockedUntil.getTime() > Date.now()) {
    throw new HttpError(
      403,
      `Too many failed attempts. Try again after ${lockState.lockedUntil.toISOString()}.`,
    );
  }

  // Case-insensitive, matching DESKTOP's own findEmployeeByCodeRow (`lower(employee_code) =
  // lower(?)`) — "emp-001" and "EMP-001" must behave identically here too.
  const employee = await withTenantContext(tenantId, (tx) =>
    tx.employee.findFirst({ where: { tenantId, employeeCode: { equals: parsed.employeeCode, mode: "insensitive" } } }),
  );
  if (!employee) {
    // Server-side only — the client always sees the same generic message either way (never reveal
    // whether a code exists to an unauthenticated caller). Distinguishing "no such employee" from
    // "wrong PIN" here is exactly what makes this diagnosable via `pm2 logs` without weakening the
    // login endpoint's own response.
    console.error(`[mobile-auth] login failed: no employee found for code '${parsed.employeeCode}' under tenant ${tenantId}`);
    throw new HttpError(401, "Invalid employee code or PIN");
  }
  if (employee.status !== "active") {
    // About the EMPLOYEE, not the business: name whose account it is, so "suspended" isn't read as
    // the business's license (which the admin panel shows separately).
    throw new HttpError(
      403,
      `The employee account ${employee.employeeCode} is ${employee.status}, so it can't sign in. A Super Admin can make it active again in Employees, or sign in with another employee code.`,
    );
  }

  const pinValid = employee.pinHash ? verifySecret(parsed.pin, employee.pinHash) : false;
  if (!pinValid) {
    console.error(
      `[mobile-auth] login failed: PIN mismatch for employee '${employee.employeeCode}' (id ${employee.id}) — ` +
        `pinHash present: ${Boolean(employee.pinHash)}, stored format: ${employee.pinHash ? (employee.pinHash.split(":").length === 3 ? "cost:salt:derived" : "salt:derived (legacy)") : "n/a"}`,
    );
    await recordFailedAttempt(tenantId, employeeCodeKey);
    throw new HttpError(401, "Invalid employee code or PIN");
  }

  // Any active employee may open the Owner App — access used to be gated behind an owner_app.view
  // permission, but per-tab/per-action scoping (visibleNavGroups in APP, requireMobilePermission
  // here) already limits what a logged-in employee can see or do, so a separate "may I even open
  // the app" gate was redundant on top of that and only added friction (2026-08-25).
  await resetFailedAttempts(tenantId, employeeCodeKey);
  await ensureMobileDeviceSequence(tenantId, employee.id, employee.mobileDeviceSequence);
  const token = signMobileToken({ employeeId: employee.id, tenantId });
  return { token };
}

/** Leases this employee's own permanent mobile document-numbering tag (the "M{N}" in
 * "INV-M3-000012") the first time they ever log in — a no-op on every later login. Keyed to the
 * Employee, not the physical device/browser: a phone's storage can be wiped and re-logged-in
 * without losing this employee's own numbering history (see Employee.mobileDeviceSequence's own
 * schema comment). Claimed atomically via `tenant.update({ nextMobileDeviceSequence: { increment:
 * 1 } })`, same pattern as activation-service.ts's registerDevice leasing a desktop's own D{N} tag —
 * a rare double-lease race (two simultaneous first-logins for the same employee) just wastes one
 * counter value, never a correctness issue, matching that same precedent's own accepted trade-off. */
async function ensureMobileDeviceSequence(
  tenantId: string,
  employeeId: string,
  existingSequence: number | null,
): Promise<void> {
  if (existingSequence !== null) return;
  await withTenantContext(tenantId, async (tx) => {
    const tenant = await tx.tenant.update({
      where: { id: tenantId },
      data: { nextMobileDeviceSequence: { increment: 1 } },
    });
    await tx.employee.update({
      where: { id: employeeId },
      data: { mobileDeviceSequence: tenant.nextMobileDeviceSequence - 1 },
    });
  });
}
