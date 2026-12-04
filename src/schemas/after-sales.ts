import { z } from "zod";
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a valid date")
  .refine(
    (v) =>
      !Number.isNaN(Date.parse(v)) &&
      new Date(v).toISOString().slice(0, 10) === v,
    "Choose a valid date",
  );
export const afterSalesInputSchema = z
  .object({
    dateReceived: date,
    customerId: z.string().trim().min(1, "Choose a customer"),
    // Optional: absent = unchanged on edit, "" on create (column default).
    individualName: z.string().trim().max(200).optional(),
    individualPhone: z.string().trim().max(40).optional(),
    purchaseReceiptDate: date,
    warrantyStatus: z.enum(["valid", "expired"]),
    productId: z.string().trim().min(1, "Choose a product"),
    productIssue: z
      .string()
      .trim()
      .min(1, "Describe the product issue")
      .max(10000),
    howToRepair: z.string().trim().max(10000),
    costCoveredBy: z.enum(["customer", "company"]),
    dateRepaired: date.nullable(),
    returnToCustomerDate: date.nullable(),
    remarks: z.string().trim().max(10000),
  })
  .superRefine((v, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    if (v.purchaseReceiptDate > v.dateReceived)
      issue(
        "purchaseReceiptDate",
        "Purchase date must be on or before date received",
      );
    if (v.dateRepaired && v.dateRepaired < v.dateReceived)
      issue("dateRepaired", "Repair date must be on or after date received");
    if (
      v.returnToCustomerDate &&
      (!v.dateRepaired || v.returnToCustomerDate < v.dateRepaired)
    )
      issue(
        "returnToCustomerDate",
        "Return date must be on or after the repair date",
      );
  });
export function assertAfterSalesDates(
  input: {
    dateRepaired: string | null;
    returnToCustomerDate: string | null;
    howToRepair: string;
  },
  status: string,
): void {
  if (
    ["repaired", "returned", "completed"].includes(status) &&
    (!input.dateRepaired || !input.howToRepair.trim())
  )
    throw new Error(
      "Add the repair date and how the product was repaired before marking it repaired",
    );
  if (["returned", "completed"].includes(status) && !input.returnToCustomerDate)
    throw new Error(
      "Add the date returned to the customer before marking it returned",
    );
}

/** The device sync boundary also validates snapshots and every audit event before storing JSON. */
export const afterSalesSyncSchema = z.intersection(
  afterSalesInputSchema,
  z.object({
    id: z.string().min(1),
    serviceNumber: z.string().min(1),
    customerName: z.string(),
    customerPhone: z.string(),
    productName: z.string(),
    productSku: z.string(),
    status: z.enum([
      "received",
      "repairing",
      "repaired",
      "returned",
      "completed",
    ]),
    localCreatedAt: z.string().datetime(),
    localUpdatedAt: z.string().datetime(),
    history: z
      .array(
        z.object({
          at: z.string().datetime(),
          by: z.string().min(1),
          byName: z.string(),
          status: z.enum([
            "received",
            "repairing",
            "repaired",
            "returned",
            "completed",
          ]),
          action: z.enum(["created", "edited", "status"]),
        }),
      )
      .min(1),
  }),
);

/** Dates are recorded atomically when the service enters the corresponding stage. */
export const afterSalesAdvanceSchema = z
  .object({
    id: z.string().trim().min(1).max(150),
    expectedUpdatedAt: z.string().datetime(),
    status: z.enum([
      "received",
      "repairing",
      "repaired",
      "returned",
      "completed",
    ]),
    dateRepaired: date.optional(),
    returnToCustomerDate: date.optional(),
    howToRepair: z.string().trim().max(10000).optional(),
  })
  .superRefine((v, ctx) => {
    if (
      (v.dateRepaired !== undefined || v.howToRepair !== undefined) &&
      v.status !== "repaired"
    )
      ctx.addIssue({
        code: "custom",
        path: ["dateRepaired"],
        message: "Repair details belong to the Repaired action",
      });
    if (v.returnToCustomerDate !== undefined && v.status !== "returned")
      ctx.addIssue({
        code: "custom",
        path: ["returnToCustomerDate"],
        message: "Return date belongs to the Returned action",
      });
  });
