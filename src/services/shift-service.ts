import { randomUUID } from "node:crypto";
import type { EmployeeShift, Prisma } from "@prisma/client";
import { z } from "zod";
import { hasProfileFeature } from "../lib/custom-profiles.js";
import { HttpError, NotFoundError } from "../lib/http-error.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import { cashUpForWindow, type CashUpMethodLine } from "./mobile-cashup-service.js";
import { superAdminEmployees } from "./order-request-service.js";
import { notifyEmployees } from "./sale-notification-service.js";

/**
 * Shifts (custom profile feature "shiftTracking"). Everyone but a Super Admin starts a shift before
 * using the system and ends it with a summary. Rules:
 *  - one shift per employee per business day (the tenant's timezone; a PC offline uses its own clock);
 *  - a shift from an earlier day that was never ended must be ended first, with the time the employee
 *    says they left (that day, after they started), and is flagged as closed late;
 *  - an ended shift is final for the day unless a Super Admin reopens it (today's only);
 *  - Super Admins get a push when each shift starts and ends, and one when a shift is still open at
 *    21:00 (or its day has passed).
 * The phone writes here directly. A PC records shifts in its own database first (it works offline) and
 * reports them through POST /order-requests/shifts/report whenever it's online: reportShifts merges a
 * report into what's here (earliest start wins, the first end wins, an end from before a reopen is
 * ignored), so the same shift started on a phone and a PC stays one shift.
 */

const NOT_ENDED_HOUR = 21;
/** A report reaching the cloud this long after the moment it records says so in the push. */
const LATE_REPORT_MS = 10 * 60 * 1000;

export type ShiftItem = {
  id: string;
  employeeId: string;
  employeeName: string;
  shiftDate: string;
  startedAt: string;
  endedAt: string | null;
  startDevice: string | null;
  endDevice: string | null;
  /** Set when an earlier day's shift was ended late: when that happened. */
  closedLateAt: string | null;
  reopenedAt: string | null;
  reopenedByName: string | null;
  /** Worked so far (to now while open). */
  minutes: number;
};

export type ShiftSummary = {
  from: string;
  to: string;
  minutes: number;
  currency: string;
  /** Counter sales plus invoices they took money on. */
  salesCount: number;
  voidedCount: number;
  totalCollectedCents: number;
  byMethod: CashUpMethodLine[];
  refundsCents: number;
  invoicesCount: number;
  invoicesValueCents: number;
  expensesCount: number;
  expensesCents: number;
};

export type MyShiftState = {
  /** The business has shifts switched on (it may still not apply to this employee). */
  enabled: boolean;
  /** This employee must be on shift to use the system (enabled, and not a Super Admin). */
  required: boolean;
  today: string;
  serverNow: string;
  /** Today's shift, open or ended. */
  current: ShiftItem | null;
  /** The oldest shift from an earlier day that was never ended: it has to be ended first. */
  unclosed: ShiftItem | null;
};

type Tx = Prisma.TransactionClient;

type Context = { timezone: string; currency: string; enabled: boolean; isSuperAdmin: boolean; employeeName: string };

function businessDay(timeZone: string, at: Date = new Date()): string {
  const format = (zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  try {
    return format(timeZone);
  } catch {
    return format("Africa/Nairobi");
  }
}

function hourIn(timeZone: string, at: Date): number {
  try {
    return Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(at));
  } catch {
    return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Nairobi", hour: "2-digit", hourCycle: "h23" }).format(at));
  }
}

/** "8:02 AM" in the business's own time. */
function clock(timeZone: string, at: Date): string {
  try {
    return at.toLocaleTimeString("en-KE", { timeZone, hour: "numeric", minute: "2-digit", hour12: true });
  } catch {
    return at.toLocaleTimeString("en-KE", { timeZone: "Africa/Nairobi", hour: "numeric", minute: "2-digit", hour12: true });
  }
}

/** "Mon 22 Dec" for a YYYY-MM-DD business day. */
function dayLabel(shiftDate: string): string {
  return new Date(`${shiftDate}T12:00:00.000Z`).toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
}

function duration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function money(cents: number, currency: string): string {
  return `${currency} ${(cents / 100).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;
}

function minutesOf(shift: Pick<EmployeeShift, "startedAt" | "endedAt">, now: Date = new Date()): number {
  return Math.max(0, Math.floor(((shift.endedAt ?? now).getTime() - shift.startedAt.getTime()) / 60_000));
}

function fullName(e: { firstName: string; lastName: string }): string {
  return `${e.firstName} ${e.lastName}`.trim();
}

async function loadContext(tx: Tx, tenantId: string, employeeId: string): Promise<Context> {
  const [tenant, employee] = await Promise.all([
    tx.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true, currency: true, customProfiles: true } }),
    tx.employee.findUnique({ where: { id: employeeId }, select: { tenantId: true, firstName: true, lastName: true, roleId: true, status: true } }),
  ]);
  if (!tenant || !employee || employee.tenantId !== tenantId) throw new NotFoundError("Employee not found");
  const role = employee.roleId ? await tx.role.findUnique({ where: { id: employee.roleId }, select: { isSuperAdmin: true } }) : null;
  return {
    timezone: tenant.timezone,
    currency: tenant.currency,
    enabled: hasProfileFeature(tenant.customProfiles, "shiftTracking"),
    isSuperAdmin: role?.isSuperAdmin ?? false,
    employeeName: fullName(employee),
  };
}

async function toItems(tx: Tx, rows: EmployeeShift[]): Promise<ShiftItem[]> {
  const ids = [...new Set(rows.flatMap((r) => [r.employeeId, r.reopenedById].filter((id): id is string => !!id)))];
  const people = ids.length > 0 ? await tx.employee.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } }) : [];
  const names = new Map(people.map((p) => [p.id, fullName(p)]));
  const now = new Date();
  return rows.map((r) => ({
    id: r.id,
    employeeId: r.employeeId,
    employeeName: names.get(r.employeeId) ?? "Unknown",
    shiftDate: r.shiftDate,
    startedAt: r.startedAt.toISOString(),
    endedAt: r.endedAt?.toISOString() ?? null,
    startDevice: r.startDevice,
    endDevice: r.endDevice,
    closedLateAt: r.closedLateAt?.toISOString() ?? null,
    reopenedAt: r.reopenedAt?.toISOString() ?? null,
    reopenedByName: r.reopenedById ? (names.get(r.reopenedById) ?? null) : null,
    minutes: minutesOf(r, now),
  }));
}

async function toItem(tx: Tx, row: EmployeeShift): Promise<ShiftItem> {
  return (await toItems(tx, [row]))[0]!;
}

/** One employee's shift changes at a time (a phone and a PC starting together stay one shift). */
async function lockEmployee(tx: Tx, tenantId: string, employeeId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`shift:${tenantId}`}), hashtext(${employeeId}))`;
}

async function stateInTx(tx: Tx, tenantId: string, employeeId: string, context: Context): Promise<MyShiftState> {
  const today = businessDay(context.timezone);
  const rows = await tx.employeeShift.findMany({
    where: { tenantId, employeeId, OR: [{ shiftDate: today }, { endedAt: null, shiftDate: { lt: today } }] },
    orderBy: { shiftDate: "asc" },
  });
  const current = rows.find((r) => r.shiftDate === today) ?? null;
  const unclosed = rows.find((r) => r.shiftDate < today && !r.endedAt) ?? null;
  return {
    enabled: context.enabled,
    required: context.enabled && !context.isSuperAdmin,
    today,
    serverNow: new Date().toISOString(),
    current: current ? await toItem(tx, current) : null,
    unclosed: unclosed ? await toItem(tx, unclosed) : null,
  };
}

export async function getMyShiftState(tenantId: string, employeeId: string): Promise<MyShiftState> {
  return withTenantContext(tenantId, async (tx) => stateInTx(tx, tenantId, employeeId, await loadContext(tx, tenantId, employeeId)));
}

/** The phone's gate (middleware/mobile-auth.ts): an employee who must be on shift uses nothing but
 * the shift screens until today's shift is open. */
export async function requireOpenShift(tx: Tx, tenantId: string, employeeId: string): Promise<void> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true, timezone: true } });
  if (!tenant || !hasProfileFeature(tenant.customProfiles, "shiftTracking")) return;
  const open = await tx.employeeShift.findFirst({
    where: { tenantId, employeeId, shiftDate: businessDay(tenant.timezone), endedAt: null },
    select: { id: true },
  });
  if (!open) throw new HttpError(403, "Start your shift to use the system.", "SHIFT_REQUIRED");
}

export async function startShift(tenantId: string, employeeId: string, device: string): Promise<MyShiftState> {
  const outcome = await withTenantContext(tenantId, async (tx) => {
    const context = await loadContext(tx, tenantId, employeeId);
    if (!context.enabled) throw new HttpError(400, "Shifts aren't switched on for this business.");
    if (context.isSuperAdmin) throw new HttpError(400, "A Super Admin doesn't need to start a shift.");
    await lockEmployee(tx, tenantId, employeeId);
    const today = businessDay(context.timezone);
    const unclosed = await tx.employeeShift.findFirst({ where: { tenantId, employeeId, endedAt: null, shiftDate: { lt: today } }, orderBy: { shiftDate: "asc" } });
    if (unclosed) throw new HttpError(409, `End your shift of ${dayLabel(unclosed.shiftDate)} first.`);
    const existing = await tx.employeeShift.findUnique({ where: { tenantId_employeeId_shiftDate: { tenantId, employeeId, shiftDate: today } } });
    if (existing?.endedAt) {
      throw new HttpError(409, `You already ended today's shift at ${clock(context.timezone, existing.endedAt)}. Only a Super Admin can reopen it.`);
    }
    const now = new Date();
    const created = existing
      ? null
      : await tx.employeeShift.create({
          data: { id: `shift_${randomUUID()}`, tenantId, employeeId, shiftDate: today, startedAt: now, startDevice: device, startNotifiedAt: now },
        });
    const state = await stateInTx(tx, tenantId, employeeId, context);
    return { state, created, context, admins: created ? await superAdminEmployees(tx, tenantId) : [] };
  });
  if (outcome.created) {
    announceStart(tenantId, outcome.admins, outcome.created, outcome.context.employeeName, outcome.context.timezone, new Date());
  }
  return outcome.state;
}

const endSchema = z.object({
  shiftId: z.string().trim().min(1),
  /** Only for an earlier day's shift: when the employee says they finished that day. */
  finishedAt: z.coerce.date().optional(),
});

export async function endShift(tenantId: string, employeeId: string, input: unknown, device: string): Promise<{ state: MyShiftState; shift: ShiftItem; summary: ShiftSummary }> {
  const parsed = endSchema.parse(input);
  const outcome = await withTenantContext(tenantId, async (tx) => {
    const context = await loadContext(tx, tenantId, employeeId);
    await lockEmployee(tx, tenantId, employeeId);
    const shift = await tx.employeeShift.findUnique({ where: { id: parsed.shiftId } });
    if (!shift || shift.tenantId !== tenantId || shift.employeeId !== employeeId) throw new NotFoundError("Shift not found");
    if (shift.endedAt) throw new HttpError(409, `This shift already ended at ${clock(context.timezone, shift.endedAt)}.`);
    const now = new Date();
    const late = shift.shiftDate < businessDay(context.timezone, now);
    let endedAt = now;
    if (late) {
      const finishedAt = parsed.finishedAt;
      if (!finishedAt) throw new HttpError(400, `Say what time you finished on ${dayLabel(shift.shiftDate)}.`);
      if (finishedAt <= shift.startedAt || finishedAt > now || businessDay(context.timezone, finishedAt) !== shift.shiftDate) {
        throw new HttpError(400, `Pick a time on ${dayLabel(shift.shiftDate)} after you started (${clock(context.timezone, shift.startedAt)}).`);
      }
      endedAt = finishedAt;
    }
    const claimed = await tx.employeeShift.updateMany({
      where: { id: shift.id, endedAt: null },
      data: { endedAt, endDevice: device, closedLateAt: late ? now : null, endNotifiedAt: now },
    });
    if (claimed.count === 0) throw new HttpError(409, "This shift already ended.");
    const ended = await tx.employeeShift.findUniqueOrThrow({ where: { id: shift.id } });
    return {
      ended,
      item: await toItem(tx, ended),
      state: await stateInTx(tx, tenantId, employeeId, context),
      context,
      admins: await superAdminEmployees(tx, tenantId),
    };
  });
  const summary = await shiftSummary(tenantId, outcome.ended, outcome.context.currency);
  announceEnd(tenantId, outcome.admins, outcome.ended, outcome.context.employeeName, outcome.context.timezone, summary, new Date());
  return { state: outcome.state, shift: outcome.item, summary };
}

const reportSchema = z.object({
  shifts: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(100),
        employeeId: z.string().trim().min(1),
        shiftDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        startedAt: z.coerce.date(),
        endedAt: z.coerce.date().nullable().optional(),
        closedLateAt: z.coerce.date().nullable().optional(),
      }),
    )
    .max(50),
});

/**
 * A PC's shifts (recorded in its own database, possibly offline) merged into the cloud's. The device
 * has already proved it belongs to this business (requireDevice); each shift names the employee who
 * was signed in on it. Returns the cloud's version of every reported shift.
 */
export async function reportShifts(tenantId: string, device: string, input: unknown): Promise<ShiftItem[]> {
  const parsed = reportSchema.parse(input);
  const receivedAt = new Date();
  type Event = { kind: "start" | "end"; row: EmployeeShift };
  const outcome = await withTenantContext(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true, currency: true } });
    const events: Event[] = [];
    const rows: EmployeeShift[] = [];
    for (const report of parsed.shifts) {
      const employee = await tx.employee.findUnique({ where: { id: report.employeeId }, select: { tenantId: true } });
      if (!employee || employee.tenantId !== tenantId) continue;
      // A PC clock running ahead never records a shift in the future.
      if (report.startedAt.getTime() > receivedAt.getTime() + 5 * 60_000) continue;
      const endedAt = report.endedAt && report.endedAt >= report.startedAt ? report.endedAt : null;
      await lockEmployee(tx, tenantId, report.employeeId);
      const existing = await tx.employeeShift.findUnique({
        where: { tenantId_employeeId_shiftDate: { tenantId, employeeId: report.employeeId, shiftDate: report.shiftDate } },
      });
      if (!existing) {
        const taken = await tx.employeeShift.findUnique({ where: { id: report.id }, select: { id: true } });
        const created = await tx.employeeShift.create({
          data: {
            id: taken ? `shift_${randomUUID()}` : report.id,
            tenantId,
            employeeId: report.employeeId,
            shiftDate: report.shiftDate,
            startedAt: report.startedAt,
            startDevice: device,
            startNotifiedAt: receivedAt,
            ...(endedAt ? { endedAt, endDevice: device, closedLateAt: report.closedLateAt ?? null, endNotifiedAt: receivedAt } : {}),
          },
        });
        events.push({ kind: "start", row: created });
        if (endedAt) events.push({ kind: "end", row: created });
        rows.push(created);
        continue;
      }
      const data: Prisma.EmployeeShiftUpdateInput = {};
      const startedAt = report.startedAt < existing.startedAt ? report.startedAt : existing.startedAt;
      if (startedAt !== existing.startedAt) data.startedAt = startedAt;
      const endCounts = endedAt && !existing.endedAt && endedAt >= startedAt && (!existing.reopenedAt || endedAt > existing.reopenedAt);
      if (endCounts) {
        data.endedAt = endedAt;
        data.endDevice = device;
        data.closedLateAt = report.closedLateAt ?? null;
        data.endNotifiedAt = receivedAt;
      }
      const row = Object.keys(data).length > 0 ? await tx.employeeShift.update({ where: { id: existing.id }, data }) : existing;
      if (endCounts) events.push({ kind: "end", row });
      rows.push(row);
    }
    const admins = events.length > 0 ? await superAdminEmployees(tx, tenantId) : [];
    const items = await toItems(tx, rows);
    return { items, events, admins, names: new Map(items.map((item) => [item.id, item.employeeName])), tenant };
  });
  for (const event of outcome.events) {
    const name = outcome.names.get(event.row.id) ?? "An employee";
    if (event.kind === "start") {
      announceStart(tenantId, outcome.admins, event.row, name, outcome.tenant.timezone, receivedAt);
    } else {
      const summary = await shiftSummary(tenantId, event.row, outcome.tenant.currency).catch(() => null);
      announceEnd(tenantId, outcome.admins, event.row, name, outcome.tenant.timezone, summary, receivedAt);
    }
  }
  return outcome.items;
}

/** A Super Admin puts an employee back on today's shift after they ended it by mistake. */
export async function reopenShift(tenantId: string, actorId: string, shiftId: string): Promise<ShiftItem> {
  const outcome = await withTenantContext(tenantId, async (tx) => {
    const context = await loadContext(tx, tenantId, actorId);
    if (!context.isSuperAdmin) throw new HttpError(403, "Only a Super Admin can reopen a shift.");
    const shift = await tx.employeeShift.findUnique({ where: { id: shiftId } });
    if (!shift || shift.tenantId !== tenantId) throw new NotFoundError("Shift not found");
    if (!shift.endedAt) throw new HttpError(409, "This shift hasn't ended.");
    if (shift.shiftDate !== businessDay(context.timezone)) throw new HttpError(409, "Only today's shift can be reopened.");
    await lockEmployee(tx, tenantId, shift.employeeId);
    const claimed = await tx.employeeShift.updateMany({
      where: { id: shift.id, endedAt: { not: null } },
      data: { endedAt: null, endDevice: null, closedLateAt: null, endNotifiedAt: null, notEndedNotifiedAt: null, reopenedAt: new Date(), reopenedById: actorId },
    });
    if (claimed.count === 0) throw new HttpError(409, "This shift was already reopened.");
    return { item: await toItem(tx, await tx.employeeShift.findUniqueOrThrow({ where: { id: shift.id } })), actorName: context.employeeName };
  });
  notifyEmployees(tenantId, [outcome.item.employeeId], {
    title: "🔓 SHIFT REOPENED",
    body: `${outcome.actorName} reopened your shift: carry on, and end it again when you finish.`,
    tag: `shift-${outcome.item.id}`,
    url: "/",
  });
  return outcome.item;
}

const listSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  employeeId: z.string().trim().min(1).optional(),
});

export type ShiftList = {
  today: string;
  items: ShiftItem[];
  /** Super Admins only: active employees who must start a shift and haven't today. */
  notStartedToday: Array<{ employeeId: string; employeeName: string }> | null;
};

/** A Super Admin sees everyone's shifts; anyone else only their own. Up to 93 days at a time. */
export async function listShifts(tenantId: string, viewerId: string, query: unknown): Promise<ShiftList> {
  const parsed = listSchema.parse(query);
  return withTenantContext(tenantId, async (tx) => {
    const context = await loadContext(tx, tenantId, viewerId);
    const today = businessDay(context.timezone);
    const to = parsed.to ?? today;
    const weekBefore = new Date(Date.parse(`${to}T12:00:00.000Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
    const limit = new Date(Date.parse(`${to}T12:00:00.000Z`) - 92 * 86_400_000).toISOString().slice(0, 10);
    const from = parsed.from && parsed.from > limit ? parsed.from : parsed.from ? limit : weekBefore;
    const employeeId = context.isSuperAdmin ? parsed.employeeId : viewerId;
    const rows = await tx.employeeShift.findMany({
      where: { tenantId, shiftDate: { gte: from, lte: to }, ...(employeeId ? { employeeId } : {}) },
      orderBy: [{ shiftDate: "desc" }, { startedAt: "desc" }],
      take: 1000,
    });
    let notStartedToday: ShiftList["notStartedToday"] = null;
    if (context.isSuperAdmin && context.enabled) {
      const [employees, roles, startedToday] = await Promise.all([
        tx.employee.findMany({ where: { tenantId, status: "active" }, select: { id: true, firstName: true, lastName: true, roleId: true } }),
        tx.role.findMany({ where: { tenantId, isSuperAdmin: true }, select: { id: true } }),
        tx.employeeShift.findMany({ where: { tenantId, shiftDate: today }, select: { employeeId: true } }),
      ]);
      const superRoles = new Set(roles.map((r) => r.id));
      const started = new Set(startedToday.map((s) => s.employeeId));
      notStartedToday = employees
        .filter((e) => !(e.roleId && superRoles.has(e.roleId)) && !started.has(e.id))
        .map((e) => ({ employeeId: e.id, employeeName: fullName(e) }))
        .sort((a, b) => a.employeeName.localeCompare(b.employeeName));
    }
    return { today, items: await toItems(tx, rows), notStartedToday };
  });
}

/** One shift with its summary (to now while still open): a Super Admin's, or the employee's own. */
export async function getShift(tenantId: string, viewerId: string, shiftId: string): Promise<{ shift: ShiftItem; summary: ShiftSummary }> {
  const { row, item, currency } = await withTenantContext(tenantId, async (tx) => {
    const context = await loadContext(tx, tenantId, viewerId);
    const row = await tx.employeeShift.findUnique({ where: { id: shiftId } });
    if (!row || row.tenantId !== tenantId || (!context.isSuperAdmin && row.employeeId !== viewerId)) throw new NotFoundError("Shift not found");
    return { row, item: await toItem(tx, row), currency: context.currency };
  });
  return { shift: item, summary: await shiftSummary(tenantId, row, currency) };
}

/** What the employee did during the shift: the same figures as their own Close Till over the shift's
 * hours (mobile-cashup-service.ts), plus the invoices they issued and the expenses they recorded. */
export async function shiftSummary(tenantId: string, shift: EmployeeShift, currency: string): Promise<ShiftSummary> {
  const to = shift.endedAt ?? new Date();
  const endExclusive = new Date(to.getTime() + 1);
  const window = { gte: shift.startedAt, lt: endExclusive };
  const [cash, invoices, expenses] = await Promise.all([
    cashUpForWindow(tenantId, { date: shift.shiftDate, start: shift.startedAt, endExclusive, employeeId: shift.employeeId, locationId: null }),
    withTenantContext(tenantId, (tx) =>
      tx.sale.aggregate({
        where: {
          tenantId,
          employeeId: shift.employeeId,
          invoiceNumber: { not: null },
          saleStatus: "completed",
          isBalanceForward: false,
          paymentStatus: { not: "cancelled" },
          localCreatedAt: window,
        },
        _count: { _all: true },
        _sum: { grandTotalCents: true },
      }),
    ),
    withTenantContext(tenantId, (tx) =>
      tx.expense.aggregate({
        where: { tenantId, createdBy: shift.employeeId, status: "active", localCreatedAt: window },
        _count: { _all: true },
        _sum: { amountCents: true },
      }),
    ),
  ]);
  return {
    from: shift.startedAt.toISOString(),
    to: to.toISOString(),
    minutes: minutesOf(shift, to),
    currency: cash.currency ?? currency,
    salesCount: cash.salesCount,
    voidedCount: cash.voidedCount,
    totalCollectedCents: cash.totalCollectedCents,
    byMethod: cash.byMethod,
    refundsCents: cash.refundsCents,
    invoicesCount: invoices._count._all,
    invoicesValueCents: invoices._sum.grandTotalCents ?? 0,
    expensesCount: expenses._count._all,
    expensesCents: expenses._sum.amountCents ?? 0,
  };
}

function lateNote(timezone: string, eventAt: Date, receivedAt: Date): string {
  return receivedAt.getTime() - eventAt.getTime() > LATE_REPORT_MS
    ? ` · recorded offline, reached the cloud at ${clock(timezone, receivedAt)}${businessDay(timezone, receivedAt) !== businessDay(timezone, eventAt) ? ` on ${dayLabel(businessDay(timezone, receivedAt))}` : ""}`
    : "";
}

/** "PC" / "phone" from the stored device label ("Desktop · …" / "Phone · …"), for a push that fits on one line. */
function deviceKind(device: string | null): string {
  if (!device) return "";
  if (device.startsWith("Desktop")) return " on PC";
  if (device.startsWith("Phone")) return " on phone";
  return "";
}

function announceStart(tenantId: string, admins: string[], shift: EmployeeShift, name: string, timezone: string, receivedAt: Date): void {
  const recipients = admins.filter((id) => id !== shift.employeeId);
  if (recipients.length === 0) return;
  const today = businessDay(timezone, receivedAt);
  notifyEmployees(tenantId, recipients, {
    // The title says what it is and the body opens with who, so the lock screen line answers both.
    title: "🟢 SHIFT STARTED",
    body: `${name} started at ${shift.shiftDate === today ? "" : `${dayLabel(shift.shiftDate)} `}${clock(timezone, shift.startedAt)}${deviceKind(shift.startDevice)}${lateNote(timezone, shift.startedAt, receivedAt)}`,
    tag: `shift-${shift.id}`,
    url: `/?tab=shifts&shift=${shift.id}`,
  });
}

function announceEnd(
  tenantId: string,
  admins: string[],
  shift: EmployeeShift,
  name: string,
  timezone: string,
  summary: ShiftSummary | null,
  receivedAt: Date,
): void {
  const recipients = admins.filter((id) => id !== shift.employeeId);
  if (recipients.length === 0 || !shift.endedAt) return;
  const figures = summary
    ? `${summary.salesCount} sale${summary.salesCount === 1 ? "" : "s"} · ${money(summary.totalCollectedCents, summary.currency)} collected · `
    : "";
  const today = businessDay(timezone, receivedAt);
  const late = shift.closedLateAt
    ? ` · closed late on ${dayLabel(businessDay(timezone, shift.closedLateAt))} (end time given by the employee)`
    : lateNote(timezone, shift.endedAt, receivedAt);
  notifyEmployees(tenantId, recipients, {
    title: "🔴 SHIFT ENDED",
    body: `${name} ended · ${duration(minutesOf(shift))} · ${figures}${shift.shiftDate === today ? "" : `${dayLabel(shift.shiftDate)} `}${clock(timezone, shift.startedAt)} – ${clock(timezone, shift.endedAt)}${late}`,
    tag: `shift-${shift.id}`,
    url: `/?tab=shifts&shift=${shift.id}`,
  });
}

/** Run every 15 minutes on the primary copy (lib/shift-scheduler.ts): a shift still open at 21:00 on
 * its day, or once its day has passed, is reported to Super Admins once, and its employee is reminded. */
export async function notifyUnendedShifts(now: Date = new Date()): Promise<number> {
  const tenants = await prisma.tenant.findMany({ where: { customProfiles: { isEmpty: false } }, select: { id: true, customProfiles: true, timezone: true } });
  let sent = 0;
  for (const tenant of tenants) {
    if (!hasProfileFeature(tenant.customProfiles, "shiftTracking")) continue;
    const today = businessDay(tenant.timezone, now);
    const late = hourIn(tenant.timezone, now) >= NOT_ENDED_HOUR;
    const due = await withTenantContext(tenant.id, async (tx) => {
      const open = await tx.employeeShift.findMany({ where: { tenantId: tenant.id, endedAt: null, notEndedNotifiedAt: null }, take: 200 });
      const claimed: EmployeeShift[] = [];
      for (const row of open) {
        if (row.shiftDate === today && !late) continue;
        const won = await tx.employeeShift.updateMany({ where: { id: row.id, endedAt: null, notEndedNotifiedAt: null }, data: { notEndedNotifiedAt: now } });
        if (won.count > 0) claimed.push(row);
      }
      if (claimed.length === 0) return null;
      return { items: await toItems(tx, claimed), admins: await superAdminEmployees(tx, tenant.id) };
    });
    if (!due) continue;
    for (const item of due.items) {
      const since = `${item.shiftDate === today ? "" : `${dayLabel(item.shiftDate)} `}${clock(tenant.timezone, new Date(item.startedAt))}`;
      notifyEmployees(tenant.id, due.admins.filter((id) => id !== item.employeeId), {
        title: "⚠️ SHIFT NOT ENDED",
        body: `${item.employeeName} has been on shift since ${since} and not ended yet (a PC that's offline may not have reported it).`,
        tag: `shift-${item.id}`,
        url: `/?tab=shifts&shift=${item.id}`,
      });
      notifyEmployees(tenant.id, [item.employeeId], {
        title: "⏰ END YOUR SHIFT",
        body: `Your shift since ${since} is still open. End it when you finish work.`,
        tag: `shift-${item.id}`,
        url: "/",
      });
      sent += 1;
    }
  }
  return sent;
}
