import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../prisma.js";

/**
 * "Supplier price changes" — a dropshipping reseller's own view of its supplier's price shifts on
 * linked products, and what happened to its own prices. Read by DESKTOP (license-key auth, see
 * activation-service.ts) and the Owner App (mobile session, reports.view). Only ever filtered by the
 * asking tenant as RESELLER: a supplier never sees anything here, and nothing is store-specific.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 500;
const dateField = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/);

export const dropshipPriceReportQuerySchema = z.object({
  startDate: dateField,
  endDate: dateField,
  /** getTimezoneOffset convention — Nairobi is -180. */
  timezoneOffsetMinutes: z.coerce.number().int().min(-720).max(840).default(-180),
  search: z.string().trim().max(100).optional(),
  /** "raised"/"lowered" = the supplier's selling price went up/down. */
  direction: z.enum(["all", "raised", "lowered"]).default("all"),
  /** "updated" = this store's prices changed with it; "kept" = they stayed the same. */
  outcome: z.enum(["all", "updated", "kept"]).default("all"),
  offset: z.coerce.number().int().min(0).default(0),
});

export type DropshipPriceReportRow = {
  id: string;
  at: string;
  supplierName: string;
  productId: string;
  productName: string;
  sku: string | null;
  kind: "supplier_change" | "rule_applied";
  /** [before, after]; null unless this store follows the supplier's prices. */
  supplierBuyingCents: [number, number] | null;
  supplierSellingCents: [number, number];
  buyingCents: [number, number];
  sellingCents: [number, number];
  outcome: "updated" | "kept";
};

export type DropshipPriceReport = {
  currency: string;
  startDate: string;
  endDate: string;
  /** This store's suppliers and how each one's prices are handled — empty while dropshipping is off. */
  suppliers: Array<{ name: string; followPrices: boolean; sellingMarkupBp: number; priceRoundingCents: number }>;
  /** Over the whole period/search, whatever the direction/outcome filters. */
  summary: { supplierChanges: number; raised: number; lowered: number; updated: number; kept: number; ruleApplied: number };
  rows: DropshipPriceReportRow[];
  /** Rows matching every filter — more than rows.length means another page (offset). */
  total: number;
};

type EventRow = Prisma.DropshipPriceEventGetPayload<object>;

function outcomeOf(e: EventRow): "updated" | "kept" {
  return e.resellerSellingBeforeCents !== e.resellerSellingAfterCents || e.resellerBuyingBeforeCents !== e.resellerBuyingAfterCents
    ? "updated"
    : "kept";
}

export async function getDropshipPriceReport(tenantId: string, query: unknown): Promise<DropshipPriceReport> {
  const parsed = dropshipPriceReportQuerySchema.parse(query);
  const offsetMs = parsed.timezoneOffsetMinutes * 60_000;
  const start = new Date(Date.parse(`${parsed.startDate}T00:00:00.000Z`) + offsetMs);
  const endExclusive = new Date(Date.parse(`${parsed.endDate}T00:00:00.000Z`) + DAY_MS + offsetMs);

  const [tenant, connections, events] = await Promise.all([
    prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { currency: true, dropshippingEnabled: true } }),
    prisma.dropshipConnection.findMany({
      where: { resellerTenantId: tenantId },
      select: { followPrices: true, sellingMarkupBp: true, priceRoundingCents: true, supplier: { select: { name: true } } },
    }),
    prisma.dropshipPriceEvent.findMany({
      where: {
        resellerTenantId: tenantId,
        createdAt: { gte: start, lt: endExclusive },
        ...(parsed.search
          ? {
              OR: [
                { productName: { contains: parsed.search, mode: "insensitive" } },
                { sku: { contains: parsed.search, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: "desc" }, { productName: "asc" }],
    }),
  ]);

  const supplierChanges = events.filter((e) => e.kind === "supplier_change");
  const summary = {
    supplierChanges: supplierChanges.length,
    raised: supplierChanges.filter((e) => e.supplierSellingAfterCents > e.supplierSellingBeforeCents).length,
    lowered: supplierChanges.filter((e) => e.supplierSellingAfterCents < e.supplierSellingBeforeCents).length,
    updated: supplierChanges.filter((e) => outcomeOf(e) === "updated").length,
    kept: supplierChanges.filter((e) => outcomeOf(e) === "kept").length,
    ruleApplied: events.length - supplierChanges.length,
  };

  const matching = events.filter((e) => {
    if (parsed.direction === "raised" && !(e.supplierSellingAfterCents > e.supplierSellingBeforeCents)) return false;
    if (parsed.direction === "lowered" && !(e.supplierSellingAfterCents < e.supplierSellingBeforeCents)) return false;
    if (parsed.outcome !== "all" && outcomeOf(e) !== parsed.outcome) return false;
    return true;
  });

  return {
    currency: tenant.currency,
    startDate: parsed.startDate,
    endDate: parsed.endDate,
    // Empty unless dropshipping is on — the apps show this report only when there's a supplier.
    suppliers: (tenant.dropshippingEnabled ? connections : []).map((c) => ({
      name: c.supplier.name,
      followPrices: c.followPrices,
      sellingMarkupBp: c.sellingMarkupBp,
      priceRoundingCents: c.priceRoundingCents,
    })),
    summary,
    rows: matching.slice(parsed.offset, parsed.offset + PAGE_SIZE).map((e) => ({
      id: e.id,
      at: e.createdAt.toISOString(),
      supplierName: e.supplierName,
      productId: e.resellerProductId,
      productName: e.productName,
      sku: e.sku,
      kind: e.kind === "rule_applied" ? "rule_applied" : "supplier_change",
      supplierBuyingCents:
        e.supplierBuyingBeforeCents !== null && e.supplierBuyingAfterCents !== null ? [e.supplierBuyingBeforeCents, e.supplierBuyingAfterCents] : null,
      supplierSellingCents: [e.supplierSellingBeforeCents, e.supplierSellingAfterCents],
      buyingCents: [e.resellerBuyingBeforeCents, e.resellerBuyingAfterCents],
      sellingCents: [e.resellerSellingBeforeCents, e.resellerSellingAfterCents],
      outcome: outcomeOf(e),
    })),
    total: matching.length,
  };
}
