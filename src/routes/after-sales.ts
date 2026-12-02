import { Router } from "express";
import { z } from "zod";
import { requireDevice } from "../middleware/device-auth.js";
import * as service from "../services/after-sales-service.js";
export const afterSalesRouter = Router();
for (const action of [
  "list",
  "lookups",
  "create",
  "update",
  "advance",
] as const) {
  afterSalesRouter.post("/" + action, requireDevice, async (req, res) => {
    const body = z
      .object({
        tenantId: z.string().min(1),
        employeeId: z.string().min(1),
        input: z.unknown().optional(),
      })
      .parse(req.body);
    const result =
      action === "list"
        ? await service.listAfterSales(body.tenantId, body.employeeId)
        : action === "lookups"
          ? await service.afterSalesLookups(body.tenantId, body.employeeId)
          : action === "advance"
            ? await service.advanceAfterSales(
                body.tenantId,
                body.employeeId,
                body.input,
              )
            : await service.saveAfterSales(
                body.tenantId,
                body.employeeId,
                body.input,
                action === "create",
              );
    res.status(action === "create" ? 201 : 200).json(result);
  });
}
