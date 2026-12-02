import { z } from "zod";
import { mobileCheckoutDeliverySchema, mobileInvoiceSchema } from "./mobile.js";

/** How the customer pays: in full before delivery (taken now, recorded on the document when it's
 * approved), or later within a number of days (the document's due date). */
export const orderPaymentTermsSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("cash_before_delivery"),
    paymentMethodId: z.string().trim().min(1, "Choose how the customer paid"),
    reference: z.string().trim().max(120).optional(),
    /** Reservation key from /mobile/mpesa/verify for a verified M-Pesa code. */
    mpesaClaimKey: z.string().trim().min(1).max(120).optional(),
  }),
  z.object({ kind: z.literal("pay_later"), days: z.coerce.number().int().min(1, "Give at least 1 day to pay").max(365) }),
]);

/** A Customer Order Request's content: an invoice whose payment is `paymentTerms` (its due date
 * follows from them). `stockSource` is the request's one choice of where its stock comes from. */
const orderRequestContentSchema = mobileInvoiceSchema
  .omit({ id: true, initialPayment: true, mpesaClaimKey: true, stockSource: true, dueDate: true })
  .extend({
    stockSource: z.enum(["storefront", "main_store"]),
    paymentTerms: orderPaymentTermsSchema,
    /** When the goods are planned to reach the customer (YYYY-MM-DD). */
    deliveryDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a delivery date")
      .optional(),
  });

export const orderRequestCreateSchema = orderRequestContentSchema.extend({
  /** Minted by the app and resent unchanged on a retry, so a dropped connection can't place the same
   * request twice. The approved invoice reuses it ("sale_" + id). */
  id: z.string().trim().min(8).max(100),
  /** An approver placing their own request approves it in the same step. */
  approveNow: z.boolean().optional().default(false),
});

export const orderRequestUpdateSchema = orderRequestContentSchema;

export const orderRequestCancelSchema = z.object({
  reason: z.string().trim().min(1, "Give a reason for cancelling it").max(500),
});

/** A rejected order's money handed back: the M-Pesa / bank reference, when there is one. */
export const orderRequestRefundSchema = z.object({
  reference: z.string().trim().max(120).optional().default(""),
});

export const orderRequestRejectSchema = z.object({
  reason: z.string().trim().min(1, "Give a reason for rejecting it").max(500),
});

/** The delivery note the stock location attaches when it releases the goods. The fee and its cost
 * were fixed when the request was approved and can't change here. */
export const orderRequestReleaseSchema = mobileCheckoutDeliverySchema.omit({ feeCents: true, costCents: true }).extend({
  /** Riders going out with the main one (custom profile feature "multipleRiders"). */
  otherRiderIds: z.array(z.string().trim().min(1)).max(10).optional().default([]),
  /** The delivery note's Logistic Details (custom profile feature "formDeliveryNote"). */
  logistics: z
    .object({
      mode: z.string().trim().max(80).optional(),
      vehicleNo: z.string().trim().max(40).optional(),
      driverName: z.string().trim().max(120).optional(),
      deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal("")),
      deliveryTime: z.string().regex(/^\d{2}:\d{2}$/).optional().or(z.literal("")),
    })
    .optional(),
});

export const orderCustomerBalanceSchema = z.object({ customerId: z.string().trim().min(1) });

export const orderRequestListSchema = z.object({
  status: z.enum(["pending", "rejected", "approved", "released", "delivered", "completed", "cancelled"]).optional(),
});

export type OrderRequestContent = z.infer<typeof orderRequestContentSchema>;
export type OrderPaymentTermsInput = z.infer<typeof orderPaymentTermsSchema>;

/** The payment terms as stored with a request. Cash before delivery is always the full total. */
export type StoredPaymentTerms =
  | {
      kind: "cash_before_delivery";
      paymentMethodId: string;
      paymentMethodName: string;
      reference: string | null;
      amountCents: number;
      /** M-Pesa codes locked to this order's future document (claimed under its sale id). */
      mpesaVerifications: Record<string, unknown> | null;
    }
  | { kind: "pay_later"; days: number };

/** What a request stores: its content with the due date worked out and the payment terms as stored. */
export type OrderRequestPayload = Omit<OrderRequestContent, "paymentTerms"> & { dueDate: string; paymentTerms: StoredPaymentTerms };
export type OrderRequestCreateInput = z.infer<typeof orderRequestCreateSchema>;
export type OrderRequestReleaseInput = z.infer<typeof orderRequestReleaseSchema>;
