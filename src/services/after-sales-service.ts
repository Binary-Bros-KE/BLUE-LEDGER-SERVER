import { Prisma } from "@prisma/client";
import { z } from "zod";
import { withTenantContext } from "../lib/tenant-context.js";
import { HttpError } from "../lib/http-error.js";
import {
  afterSalesAdvanceSchema,
  afterSalesInputSchema,
  assertAfterSalesDates,
} from "../schemas/after-sales.js";
import {
  assertAfterSalesTransition,
  type AfterSalesCase,
  type AfterSalesEvent,
} from "../lib/after-sales.js";

type Row = Prisma.AfterSalesCaseGetPayload<object>;
const key = z.string().trim().min(1).max(150);
const command = z.object({
  id: key,
  expectedUpdatedAt: z.string().datetime().optional(),
  input: afterSalesInputSchema,
});
const dto = (r: Row): AfterSalesCase => ({
  ...r,
  status: r.status as AfterSalesCase["status"],
  warrantyStatus: r.warrantyStatus as AfterSalesCase["warrantyStatus"],
  costCoveredBy: r.costCoveredBy as AfterSalesCase["costCoveredBy"],
  history: r.history as unknown as AfterSalesEvent[],
  createdAt: r.localCreatedAt.toISOString(),
  updatedAt: r.localUpdatedAt.toISOString(),
});
export async function requireAfterSalesActor(
  tx: Prisma.TransactionClient,
  tenantId: string,
  employeeId: string,
  action: string,
) {
  const employee = await tx.employee.findFirst({
    where: { id: employeeId, tenantId, status: "active" },
  });
  if (!employee) throw new HttpError(403, "This account is no longer active");
  const role = employee.roleId
    ? await tx.role.findFirst({ where: { id: employee.roleId, tenantId } })
    : null;
  if (action !== "view" && !role?.isSuperAdmin && !employee.afterSalesCrud)
    throw new HttpError(
      403,
      "You don't have permission to " + action + " after sales services",
    );
  return {
    employeeId: employee.id,
    name: (employee.firstName + " " + employee.lastName).trim(),
    isSuperAdmin: role?.isSuperAdmin ?? false,
  };
}
export async function listAfterSales(tenantId: string, employeeId: string) {
  return withTenantContext(tenantId, async (tx) => {
    await requireAfterSalesActor(tx, tenantId, employeeId, "view");
    return (
      await tx.afterSalesCase.findMany({
        where: { tenantId },
        orderBy: [{ localUpdatedAt: "desc" }, { id: "asc" }],
      })
    ).map(dto);
  });
}
export async function afterSalesLookups(tenantId: string, employeeId: string) {
  return withTenantContext(tenantId, async (tx) => {
    await requireAfterSalesActor(tx, tenantId, employeeId, "view");
    const [customers, products] = await Promise.all([
      tx.customer.findMany({
        where: { tenantId },
        select: { id: true, name: true, phone: true },
        orderBy: { name: "asc" },
      }),
      tx.product.findMany({
        where: { tenantId },
        select: { id: true, name: true, sku: true },
        orderBy: { name: "asc" },
      }),
    ]);
    return { customers, products };
  });
}
export async function saveAfterSales(
  tenantId: string,
  employeeId: string,
  input: unknown,
  create: boolean,
) {
  const parsed = command.parse(input);
  return withTenantContext(tenantId, async (tx) => {
    const a = await requireAfterSalesActor(
      tx,
      tenantId,
      employeeId,
      create ? "create" : "edit",
    );
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${parsed.id}))`;
    const existing = await tx.afterSalesCase.findFirst({
      where: { id: parsed.id, tenantId },
    });
    if (create && existing) {
      return dto(existing);
    }
    if (!create && !existing)
      throw new HttpError(404, "After sales service not found");
    if (existing) {
      if (parsed.expectedUpdatedAt !== existing.localUpdatedAt.toISOString())
        throw new HttpError(
          409,
          "This service changed on another device. Refresh before saving.",
        );
    }
    const customer = await tx.customer.findFirst({
      where: { id: parsed.input.customerId, tenantId },
    });
    const product = await tx.product.findFirst({
      where: { id: parsed.input.productId, tenantId },
    });
    if (!customer || !product)
      throw new HttpError(
        400,
        "Choose an existing customer and product from this business",
      );
    try {
      assertAfterSalesDates(parsed.input, existing?.status ?? "received");
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    const now = new Date(
      Math.max(
        Date.now(),
        existing ? existing.localUpdatedAt.getTime() + 1 : 0,
      ),
    );
    const history = [
      ...((existing?.history as unknown as AfterSalesEvent[]) ?? []),
      {
        at: now.toISOString(),
        by: a.employeeId,
        byName: a.name,
        status: existing?.status ?? "received",
        action: create ? "created" : "edited",
      },
    ];
    const data = {
      ...parsed.input,
      customerName: customer.name,
      customerPhone: customer.phone,
      productName: product.name,
      productSku: product.sku,
      history: history as Prisma.InputJsonValue,
      localUpdatedAt: now,
      syncedAt: new Date(),
      deviceId: "owner-app",
    };
    const row = existing
      ? await tx.afterSalesCase.update({ where: { id: parsed.id }, data })
      : await tx.afterSalesCase.create({
          data: {
            ...data,
            id: parsed.id,
            tenantId,
            serviceNumber:
              "AS-" +
              parsed.id
                .replace(/^after_sales_/, "")
                .replaceAll("-", "")
                .slice(0, 12)
                .toUpperCase(),
            status: "received",
            localCreatedAt: now,
          },
        });
    return dto(row);
  });
}
export async function advanceAfterSales(
  tenantId: string,
  employeeId: string,
  input: unknown,
) {
  const parsed = afterSalesAdvanceSchema.parse(input);
  return withTenantContext(tenantId, async (tx) => {
    const a = await requireAfterSalesActor(tx, tenantId, employeeId, "edit");
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${parsed.id}))`;
    const row = await tx.afterSalesCase.findFirst({
      where: { id: parsed.id, tenantId },
    });
    if (!row) throw new HttpError(404, "After sales service not found");
    if (row.localUpdatedAt.toISOString() !== parsed.expectedUpdatedAt)
      throw new HttpError(
        409,
        "This service changed on another device. Refresh before changing its status.",
      );
    const details = afterSalesInputSchema.parse({
      ...row,
      dateRepaired: parsed.dateRepaired ?? row.dateRepaired,
      returnToCustomerDate:
        parsed.returnToCustomerDate ?? row.returnToCustomerDate,
      howToRepair: parsed.howToRepair ?? row.howToRepair,
    });
    try {
      assertAfterSalesTransition(
        row.status as AfterSalesCase["status"],
        parsed.status,
      );
      assertAfterSalesDates(details, parsed.status);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    const now = new Date(
      Math.max(Date.now(), row.localUpdatedAt.getTime() + 1),
    );
    const history = [
      ...(row.history as unknown as AfterSalesEvent[]),
      {
        at: now.toISOString(),
        by: a.employeeId,
        byName: a.name,
        status: parsed.status,
        action: "status",
      },
    ];
    return dto(
      await tx.afterSalesCase.update({
        where: { id: row.id },
        data: {
          ...details,
          status: parsed.status,
          history: history as Prisma.InputJsonValue,
          localUpdatedAt: now,
          syncedAt: new Date(),
          deviceId: "owner-app",
        },
      }),
    );
  });
}
