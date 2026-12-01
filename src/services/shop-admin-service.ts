import { promises as dns } from "node:dns";
import { Prisma, type WebStore } from "@prisma/client";
import { env } from "../env.js";
import { HttpError } from "../lib/http-error.js";
import {
  isHostingAutomationConfigured,
  previewHostname,
  syncStoreHostnames,
  type HostingResult,
} from "../lib/netlify-hosting.js";
import { readThemeColors, type ThemeColors } from "../lib/storefront-templates.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import type { ShopDomainInput, ShopProvisionInput, ShopUpdateInput } from "../schemas/shop.js";

/** A custom domain and its www twin — both go on Netlify (and its certificate), and both serve the
 * store (middleware/shop-tenant.ts strips "www."). Preview subdomains never get a www. */
function customHosts(domain: string | null | undefined): string[] {
  if (!domain) return [];
  const bare = domain.toLowerCase().replace(/^www./, "");
  return [bare, `www.${bare}`];
}

// The dashboard's "Online Store" panel reads this whole thing, and every mutation returns a fresh
// copy so the panel can re-render off one response.
export type ShopOverview = {
  store: WebStore | null;
  /** per-tenant à-la-carte flag (Tenant.ecommerceEnabled) */
  ecommerceEnabled: boolean;
  /** plan-tier flag (Plan.featureEcommerce) */
  planFeatureEcommerce: boolean;
  /** `<subdomain>.<this>` is the preview URL */
  storefrontBaseDomain: string;
  /** what a client CNAMEs their own domain at; null if not configured yet */
  storefrontPublicHost: string | null;
  fulfilmentLocationName: string | null;
  publishedCount: number;
  activeProductCount: number;
  categoryCount: number;
  /** Whether shop hostnames are added to the Netlify project automatically (lib/netlify-hosting.ts). */
  hostingAutomation: boolean;
  /** Set on responses to actions that touched hostnames — what happened on Netlify. */
  hosting?: HostingResult;
};

/** Drops null/absent roles so the stored JSON only ever holds real overrides ({} = all defaults). */
function toStoredColors(input: Partial<Record<keyof ThemeColors, string | null | undefined>>): ThemeColors {
  return readThemeColors(Object.fromEntries(Object.entries(input).filter(([, v]) => typeof v === "string")));
}

async function loadTenant(tenantId: string) {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    include: { subscription: { include: { plan: true } }, webStore: true, license: true },
  });
  if (!tenant) throw new HttpError(404, "Tenant not found");
  return tenant;
}

async function productStats(tenantId: string, fulfilmentLocationId: string | null) {
  return withTenantContext(tenantId, async (tx) => {
    const [publishedCount, activeProductCount, cats, loc] = await Promise.all([
      tx.product.count({ where: { publishedOnline: true, isRawMaterial: false, status: "active" } }),
      tx.product.count({ where: { status: "active" } }),
      tx.product.groupBy({
        by: ["categoryId"],
        where: { publishedOnline: true, isRawMaterial: false, status: "active", categoryId: { not: null } },
        _count: { _all: true },
      }),
      fulfilmentLocationId
        ? tx.location.findUnique({ where: { id: fulfilmentLocationId }, select: { locationName: true } })
        : Promise.resolve(null),
    ]);
    return {
      publishedCount,
      activeProductCount,
      categoryCount: cats.length,
      fulfilmentLocationName: loc?.locationName ?? null,
    };
  });
}

async function buildOverview(tenantId: string): Promise<ShopOverview> {
  const tenant = await loadTenant(tenantId);
  const stats = await productStats(tenantId, tenant.webStore?.fulfilmentLocationId ?? null);
  return {
    store: tenant.webStore,
    ecommerceEnabled: tenant.ecommerceEnabled,
    planFeatureEcommerce: tenant.subscription?.plan.featureEcommerce ?? false,
    storefrontBaseDomain: env.STOREFRONT_BASE_DOMAIN,
    storefrontPublicHost: env.STOREFRONT_PUBLIC_HOST || null,
    ...stats,
    hostingAutomation: isHostingAutomationConfigured(),
  };
}

export function getShopOverview(tenantId: string): Promise<ShopOverview> {
  return buildOverview(tenantId);
}

/** Uniqueness on subdomain / customDomain is enforced by the DB too (@unique) — this just turns
 * the raw P2002 into a friendly 409 before it ever hits the client. */
async function assertSubdomainFree(subdomain: string, exceptTenantId: string): Promise<void> {
  const existing = await prisma.webStore.findUnique({ where: { subdomain }, select: { tenantId: true } });
  if (existing && existing.tenantId !== exceptTenantId) {
    throw new HttpError(409, `The address "${subdomain}" is already taken by another store`);
  }
}

async function assertDomainFree(domain: string, exceptTenantId: string): Promise<void> {
  const existing = await prisma.webStore.findUnique({ where: { customDomain: domain }, select: { tenantId: true } });
  if (existing && existing.tenantId !== exceptTenantId) {
    throw new HttpError(409, `The domain "${domain}" is already connected to another store`);
  }
}

export async function provisionStore(tenantId: string, input: ShopProvisionInput): Promise<ShopOverview> {
  const tenant = await loadTenant(tenantId);
  if (!tenant.license) throw new HttpError(400, "Tenant has no license");
  if (tenant.webStore) throw new HttpError(409, "This tenant already has an online store");

  await assertSubdomainFree(input.subdomain, tenantId);
  if (input.customDomain) await assertDomainFree(input.customDomain, tenantId);

  await prisma.$transaction([
    prisma.tenant.update({ where: { id: tenantId }, data: { ecommerceEnabled: true } }),
    prisma.webStore.create({
      data: {
        tenantId,
        subdomain: input.subdomain,
        customDomain: input.customDomain ?? null,
        domainStatus: input.customDomain ? "PENDING_DNS" : "NONE",
        status: "DRAFT",
        fulfilmentLocationId: input.fulfilmentLocationId ?? null,
        currency: input.currency ?? tenant.currency,
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(input.themeColors ? { themeColorsJson: toStoredColors(input.themeColors) } : {}),
      },
    }),
  ]);

  const hosting = await syncStoreHostnames({ add: [previewHostname(input.subdomain), ...customHosts(input.customDomain)] });
  return { ...(await buildOverview(tenantId)), hosting };
}

/** Re-adds this store's hostnames on Netlify (idempotent) — the "fix HTTPS" button, and how stores
 * created before the automation existed get covered. */
export async function syncHosting(tenantId: string): Promise<ShopOverview> {
  const tenant = await loadTenant(tenantId);
  if (!tenant.webStore) throw new HttpError(404, "This tenant has no online store yet");
  const hosting = await syncStoreHostnames({
    add: [previewHostname(tenant.webStore.subdomain), ...customHosts(tenant.webStore.customDomain)],
  });
  return { ...(await buildOverview(tenantId)), hosting };
}

export async function updateStore(tenantId: string, input: ShopUpdateInput): Promise<ShopOverview> {
  const tenant = await loadTenant(tenantId);
  if (!tenant.webStore) throw new HttpError(404, "This tenant has no online store yet");

  if (input.subdomain && input.subdomain !== tenant.webStore.subdomain) {
    await assertSubdomainFree(input.subdomain, tenantId);
  }

  const data: Prisma.WebStoreUpdateInput = {};
  if (input.subdomain !== undefined) data.subdomain = input.subdomain;
  if (input.currency !== undefined) data.currency = input.currency;
  if (input.fulfilmentLocationId !== undefined) data.fulfilmentLocationId = input.fulfilmentLocationId ?? null;
  if (input.status !== undefined) data.status = input.status;
  if (input.templateId !== undefined) data.templateId = input.templateId;
  if (input.themeColors !== undefined) data.themeColorsJson = toStoredColors(input.themeColors);
  if (input.pricing !== undefined) data.pricingJson = input.pricing;

  await prisma.webStore.update({ where: { tenantId }, data });

  const oldSub = tenant.webStore.subdomain;
  if (input.subdomain !== undefined && input.subdomain !== oldSub) {
    const hosting = await syncStoreHostnames({ add: [previewHostname(input.subdomain)], remove: [previewHostname(oldSub)] });
    return { ...(await buildOverview(tenantId)), hosting };
  }
  return buildOverview(tenantId);
}

export async function setDomain(tenantId: string, input: ShopDomainInput): Promise<ShopOverview> {
  const tenant = await loadTenant(tenantId);
  if (!tenant.webStore) throw new HttpError(404, "This tenant has no online store yet");

  const previous = tenant.webStore.customDomain;

  if (input.customDomain === null) {
    await prisma.webStore.update({
      where: { tenantId },
      data: { customDomain: null, domainStatus: "NONE" },
    });
    const hosting = await syncStoreHostnames({ remove: customHosts(previous) });
    return { ...(await buildOverview(tenantId)), hosting };
  }

  await assertDomainFree(input.customDomain, tenantId);
  await prisma.webStore.update({
    where: { tenantId },
    data: { customDomain: input.customDomain, domainStatus: "PENDING_DNS" },
  });
  const hosting = await syncStoreHostnames({
    add: customHosts(input.customDomain),
    remove: previous && previous !== input.customDomain ? customHosts(previous) : [],
  });
  return { ...(await buildOverview(tenantId)), hosting };
}

export async function verifyDomain(tenantId: string): Promise<ShopOverview & { detail: string }> {
  const tenant = await loadTenant(tenantId);
  const domain = tenant.webStore?.customDomain;
  if (!tenant.webStore || !domain) throw new HttpError(400, "No custom domain to verify");

  const expect = env.STOREFRONT_PUBLIC_HOST.toLowerCase();
  let cnames: string[] = [];
  try {
    cnames = (await dns.resolveCname(domain)).map((c) => c.toLowerCase());
  } catch {
    // no CNAME record (yet) — fall through to the A-record / failure paths
  }

  const cnameMatches =
    expect.length > 0 && cnames.some((c) => c === expect || c.endsWith(`.${expect}`));

  let aRecords: string[] = [];
  if (!cnameMatches) {
    try {
      aRecords = await dns.resolve4(domain);
    } catch {
      // domain doesn't resolve at all
    }
  }

  // Pass conditions:
  //  - CNAME points at the storefront host (the clean case), OR
  //  - no expected host is configured and the domain resolves at all, OR
  //  - an A record exists (proxied/flattened domains hide the CNAME behind an A record).
  const ok = cnameMatches || (expect.length === 0 && (cnames.length > 0 || aRecords.length > 0)) || aRecords.length > 0;

  if (!ok) {
    const detail = cnames.length
      ? `${domain} currently points to ${cnames.join(", ")}${expect ? ` — expected a CNAME to ${expect}` : ""}`
      : `${domain} has no CNAME/A record yet — add the DNS record and try again in a few minutes`;
    throw new HttpError(422, detail, "DNS_NOT_READY");
  }

  await prisma.webStore.update({ where: { tenantId }, data: { domainStatus: "LIVE" } });
  const overview = await buildOverview(tenantId);
  const detail = cnameMatches
    ? `CNAME → ${cnames.join(", ")}`
    : cnames.length
      ? `CNAME → ${cnames.join(", ")}`
      : `A → ${aRecords.join(", ")}`;
  return { ...overview, detail };
}

// Publishing products, and setting online price / description / photos, is done by the shop owner
// from the desktop POS "Online Store" tab — it writes plain (synced) Product columns locally and
// the sync engine carries them to the cloud. The dashboard used to own a bulk-publish endpoint
// here; it was removed so there's exactly one place that decides what's in the online catalogue.
