import { z } from "zod";
import { mobileCheckoutDeliverySchema, mobileInvoiceSchema } from "./mobile.js";

/** A Customer Order Request's content: an invoice without any payment (money is only ever taken on
 * the approved invoice). `stockSource` is the request's one choice of where its stock comes from. */
const orderRequestContentSchema = mobileInvoiceSchema
  .omit({ id: true, initialPayment: true, mpesaClaimKey: true, stockSource: true })
  .extend({ stockSource: z.enum(["storefront", "main_store"]) });

export const orderRequestCreateSchema = orderRequestContentSchema.extend({
  /** Minted by the app and resent unchanged on a retry, so a dropped connection can't place the same
   * request twice. The approved invoice reuses it ("sale_" + id). */
  id: z.string().trim().min(8).max(100),
  /** An approver placing their own request approves it in the same step. */
  approveNow: z.boolean().optional().default(false),
});

export const orderRequestUpdateSchema = orderRequestContentSchema;

export const orderRequestRejectSchema = z.object({
  reason: z.string().trim().min(1, "Give a reason for rejecting it").max(500),
});

/** The delivery note the stock location attaches when it releases the goods. The fee and its cost
 * were fixed when the request was approved and can't change here. */
export const orderRequestReleaseSchema = mobileCheckoutDeliverySchema.omit({ feeCents: true, costCents: true });

export const orderRequestListSchema = z.object({
  status: z.enum(["pending", "rejected", "approved", "released", "delivered", "completed"]).optional(),
});

export type OrderRequestContent = z.infer<typeof orderRequestContentSchema>;
export type OrderRequestCreateInput = z.infer<typeof orderRequestCreateSchema>;
export type OrderRequestReleaseInput = z.infer<typeof orderRequestReleaseSchema>;
