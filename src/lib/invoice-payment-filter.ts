import type { Prisma } from "@prisma/client";
import { z } from "zod";

export const paymentDateRangeSchema = z.object({
  paymentFrom: z.string().datetime().optional(),
  paymentTo: z.string().datetime().optional(),
}).refine((v) => (!v.paymentFrom && !v.paymentTo) || (Boolean(v.paymentFrom && v.paymentTo) && Date.parse(v.paymentTo!) > Date.parse(v.paymentFrom!) && Date.parse(v.paymentTo!) - Date.parse(v.paymentFrom!) <= 27 * 60 * 60 * 1000), "Choose one valid payment date.");
export type PaymentDateRange = z.infer<typeof paymentDateRangeSchema>;

/** Payment timestamps are persisted as UTC ISO strings by both apps. Filter before list limits. */
export async function invoiceIdsWithPayment(tx: Prisma.TransactionClient, tenantId: string, range: PaymentDateRange): Promise<string[] | undefined> {
  if (!range.paymentFrom || !range.paymentTo) return undefined;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM sales
    WHERE tenant_id = ${tenantId} AND invoice_number IS NOT NULL
      AND jsonb_path_exists(
        CASE WHEN jsonb_typeof(payments) = 'array' THEN payments ELSE '[]'::jsonb END,
        '$[*] ? (@.amountCents > 0 && @.receivedAt >= $from && @.receivedAt < $to)',
        jsonb_build_object('from', ${range.paymentFrom}::text, 'to', ${range.paymentTo}::text)
      )
  `;
  return rows.map((row) => row.id);
}
