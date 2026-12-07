import { prisma } from "../prisma.js";

/**
 * USD ↔ KES for purchases from suppliers who trade in dollars (Supplier.currency "USD"). The books stay
 * in shillings: every amount is stored in KES cents, and a purchase / supplier payment / balance
 * adjustment keeps the rate it was made with (exchangeRate = shillings per 1 USD), so the dollar figure
 * shown next to it never changes later. Today's rate comes from a free daily market feed
 * (open.er-api.com, refreshed once a day) and only pre-fills forms; whoever records the purchase may
 * type the bank's actual rate instead.
 */

const FEED_URL = "https://open.er-api.com/v6/latest/USD";
const FETCH_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type ExchangeRateQuote = { currency: "USD"; rate: number; rateDate: string; source: string };

/** Fetches today's USD → KES rate and stores it (one row per day; a later fetch the same day updates it). */
export async function refreshUsdRate(): Promise<ExchangeRateQuote | null> {
  try {
    const res = await fetch(FEED_URL, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { result?: string; rates?: Record<string, number>; time_last_update_unix?: number };
    const rate = body.rates?.KES;
    if (body.result !== "success" || typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) throw new Error("no KES rate in the feed");
    const rateDate = new Date((body.time_last_update_unix ?? Date.now() / 1000) * 1000).toISOString().slice(0, 10);
    const rounded = Math.round(rate * 10_000) / 10_000;
    await prisma.exchangeRate.upsert({
      where: { base_quote_rateDate: { base: "USD", quote: "KES", rateDate } },
      create: { base: "USD", quote: "KES", rateDate, rate: rounded, source: "open.er-api.com" },
      update: { rate: rounded, fetchedAt: new Date() },
    });
    return { currency: "USD", rate: rounded, rateDate, source: "open.er-api.com" };
  } catch (err) {
    console.error("[exchange-rates] USD rate fetch failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** The latest stored USD → KES rate (fetched on the spot if none is stored yet). */
export async function latestUsdRate(): Promise<ExchangeRateQuote | null> {
  const row = await prisma.exchangeRate.findFirst({ where: { base: "USD", quote: "KES" }, orderBy: { rateDate: "desc" } });
  if (row) return { currency: "USD", rate: row.rate, rateDate: row.rateDate, source: row.source };
  return refreshUsdRate();
}

/** A rate typed on a form, or today's; null for a shillings supplier. */
export async function rateForSupplier(supplierCurrency: string, typed: number | null | undefined): Promise<number | null> {
  if (supplierCurrency !== "USD") return null;
  if (typed && Number.isFinite(typed) && typed > 0) return Math.round(typed * 10_000) / 10_000;
  return (await latestUsdRate())?.rate ?? null;
}

/** Called once at server boot on the primary copy (see index.ts). */
export function startExchangeRateScheduler(): void {
  void refreshUsdRate();
  setInterval(() => void refreshUsdRate(), FETCH_INTERVAL_MS);
}
