import { latestUsdRate } from "./exchange-rates.js";
import type { Prisma } from "@prisma/client";

/** Match DESKTOP reconcileAllSupplierBalances. Purchase-linked ledger entries are audit history,
 * including legacy multi-device corrections; only standalone adjustments affect this calculation.
 * Keep signed balances (supplier credits offset debts) and include every purchase status, as desktop does.
 */
export async function supplierBalances(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  tenantId: string,
  supplierId: string | null = null,
): Promise<Map<string, number>> {
  const rows = await tx.$queryRaw<Array<{ id: string; balanceCents: bigint | number }>>`
    SELECT s.id,
      COALESCE((
        SELECT SUM(
          (CASE WHEN p."receivedValueCents" > 0
            THEN p."receivedValueCents" + p."shippingCostCents"
            ELSE p."receivedValueCents" END) - p."amountPaidCents"
        ) FROM purchases p WHERE p."supplierId" = s.id AND p."tenantId" = s."tenantId"
      ), 0)
      + COALESCE((
        SELECT SUM(e."amountCents") FROM supplier_balance_entries e
        WHERE e."supplierId" = s.id AND e."tenantId" = s."tenantId" AND e."referenceId" IS NULL
      ), 0) AS "balanceCents"
    FROM suppliers s
    WHERE s."tenantId" = ${tenantId} AND s.id = COALESCE(${supplierId}, s.id)
  `;
  return new Map(rows.map(row => [row.id, Number(row.balanceCents)]));
}

/** supplierBalances in dollars, for suppliers who trade in USD: every purchase's payable and paid
 * amounts at that purchase's own rate (its payments use it too), and every standalone adjustment at
 * its own. Rows without a rate (recorded before the supplier was set to USD) are left out. */
export async function supplierUsdBalances(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  tenantId: string,
  supplierId: string | null = null,
): Promise<Map<string, number>> {
  // A purchase or adjustment recorded before the supplier was set to USD has no rate of its own: it
  // counts at today's rate (without one it would add nothing and the balance would read $0.00).
  const today = (await latestUsdRate())?.rate ?? null;
  const rows = await tx.$queryRaw<Array<{ id: string; balanceUsd: number | null }>>`
    SELECT s.id,
      COALESCE((
        SELECT SUM(
          ((CASE WHEN p."receivedValueCents" > 0
            THEN p."receivedValueCents" + p."shippingCostCents"
            ELSE p."receivedValueCents" END) - p."amountPaidCents") / 100.0 / (CASE WHEN p."exchangeRate" > 0 THEN p."exchangeRate" ELSE ${today}::float8 END)
        ) FROM purchases p WHERE p."supplierId" = s.id AND p."tenantId" = s."tenantId"
      ), 0)
      + COALESCE((
        SELECT SUM(e."amountCents" / 100.0 / (CASE WHEN e."exchangeRate" > 0 THEN e."exchangeRate" ELSE ${today}::float8 END)) FROM supplier_balance_entries e
        WHERE e."supplierId" = s.id AND e."tenantId" = s."tenantId" AND e."referenceId" IS NULL
      ), 0) AS "balanceUsd"
    FROM suppliers s
    WHERE s."tenantId" = ${tenantId} AND s.id = COALESCE(${supplierId}, s.id) AND s.currency = 'USD'
  `;
  return new Map(rows.map((row) => [row.id, Math.round(Number(row.balanceUsd ?? 0) * 100) / 100]));
}
