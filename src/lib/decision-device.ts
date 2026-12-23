import type { NextFunction, Request, Response } from "express";
import { prisma } from "../prisma.js";
import { withTenantContext } from "./tenant-context.js";

/**
 * Which phone or desktop made each approval decision (approve / reject of an order, goods received
 * note, expense, invoice cancellation, void, return or requisition), so "who approved this?" can be
 * answered when one account is signed in on several phones. Written after the decision succeeded,
 * never blocking it. The phone sends `X-Client-Device` (model + Android version from Chrome's client
 * hints; the plain user agent hides the model); a desktop is named from its Device row.
 */

const DECISION_PATH = /\/(approve|reject|approved|rejected)$/;

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
  return text || null;
}

/** "Android 10 · Chrome 158" when the phone didn't send its model (older app, other browsers). */
function fromUserAgent(ua: string | undefined): string | null {
  if (!ua) return null;
  const android = /Android ([\d.]+)/.exec(ua)?.[1];
  const ios = /(?:iPhone|iPad).*?OS ([\d_]+)/.exec(ua)?.[1];
  const chrome = /Chrome\/(\d+)/.exec(ua)?.[1];
  const os = android ? `Android ${android}` : ios ? `iOS ${ios.replace(/_/g, ".")}` : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : null;
  return [os, chrome ? `Chrome ${chrome}` : null].filter(Boolean).join(" · ") || null;
}

function record(tenantId: string, employeeId: string, recordId: string, action: string, device: string | null, ip: string | null): void {
  void withTenantContext(tenantId, (tx) =>
    tx.approvalDevice.create({ data: { tenantId, employeeId, recordId, action, device, ip } }),
  ).catch((err) => console.error("[decision-device] not recorded", err instanceof Error ? err.message : err));
}

/** Phone routes: the record id is the path segment before the decision (…/:id/approve). */
export function logPhoneDecisionDevice(req: Request, res: Response, next: NextFunction): void {
  const match = req.method === "POST" ? DECISION_PATH.exec(req.path) : null;
  if (match) {
    res.on("finish", () => {
      const session = req.mobileSession;
      if (!session || res.statusCode >= 300) return;
      const parts = req.path.split("/").filter(Boolean);
      const recordId = parts.at(-2);
      if (!recordId) return;
      const device = cleanText(req.get("x-client-device"), 160) ?? fromUserAgent(req.get("user-agent"));
      record(session.tenantId, session.employeeId, recordId, `phone ${match[1]}`, device, cleanText(req.ip, 64));
    });
  }
  next();
}

/** Desktop device routes (/order-requests/…/approve|reject): the record id travels in the body. */
export function logDesktopDecisionDevice(req: Request, res: Response, next: NextFunction): void {
  const match = req.method === "POST" ? DECISION_PATH.exec(req.path) : null;
  if (match) {
    res.on("finish", () => {
      const context = req.syncContext;
      const body = req.body as { employeeId?: unknown; id?: unknown };
      if (!context || res.statusCode >= 300 || typeof body.employeeId !== "string" || typeof body.id !== "string") return;
      void prisma.device
        .findUnique({ where: { id: context.deviceId }, select: { deviceName: true, appVersion: true, osName: true } })
        .then((d) => {
          const device = d ? `Desktop · ${[d.deviceName, d.osName, d.appVersion ? `v${d.appVersion}` : null].filter(Boolean).join(" · ")}` : "Desktop";
          record(context.tenantId, body.employeeId as string, body.id as string, `desktop ${match[1]}`, device, cleanText(req.ip, 64));
        })
        .catch(() => undefined);
    });
  }
  next();
}

/** The device behind each decided record (the latest decision per record). */
export async function decisionDevices(
  tx: Parameters<Parameters<typeof withTenantContext>[1]>[0],
  tenantId: string,
  recordIds: string[],
): Promise<Map<string, string>> {
  if (recordIds.length === 0) return new Map();
  const rows = await tx.approvalDevice.findMany({
    where: { tenantId, recordId: { in: recordIds } },
    orderBy: { at: "asc" },
    select: { recordId: true, device: true },
  });
  return new Map(rows.filter((r) => r.device).map((r) => [r.recordId, r.device as string]));
}

/** "Phone · Samsung SM-A155F · Android 14" for a phone request (shift starts and ends too). */
export function phoneDeviceLabel(req: Request): string {
  const device = cleanText(req.get("x-client-device"), 160) ?? fromUserAgent(req.get("user-agent"));
  return device ? `Phone · ${device}` : "Phone";
}

/** "Desktop · FRONT-PC · Windows · v2.6.1" from a device row. */
export async function desktopDeviceLabel(deviceId: string): Promise<string> {
  const d = await prisma.device.findUnique({ where: { id: deviceId }, select: { deviceName: true, appVersion: true, osName: true } }).catch(() => null);
  return d ? `Desktop · ${[d.deviceName, d.osName, d.appVersion ? `v${d.appVersion}` : null].filter(Boolean).join(" · ")}` : "Desktop";
}
