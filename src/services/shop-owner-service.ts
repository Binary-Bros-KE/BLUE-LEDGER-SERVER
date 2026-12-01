import { readWebPricing, type WebPricing } from "../lib/web-pricing.js";
import { Prisma } from "@prisma/client";
import { env } from "../env.js";
import { HttpError } from "../lib/http-error.js";
import {
  isR2Configured,
  deleteStoredImage,
  uploadProductImage,
  uploadThemeImage,
  type UploadedImage,
} from "../lib/r2.js";
import { readTemplateId } from "../lib/storefront-templates.js";
import { mergeTheme } from "../lib/trylist-theme.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";
import type {
  DeliveryMethodCreateInput,
  DeliveryMethodUpdateInput,
  ProductImageDeleteInput,
  ProductImageUploadInput,
  StoreConfigUpdateInput,
  ThemeImageUploadInput,
  ThemeUpdateInput,
} from "../schemas/shop.js";

/**
 * The tenant-facing side of the online store, called by the desktop POS "Online Store" tab
 * (device-authed via requireDevice — see routes/shop-admin.ts). The account/dashboard side
 * (provision a store, connect a domain, verify DNS) lives in shop-admin-service.ts and is
 * deliberately kept separate: a shop owner manages their catalogue and storefront look; Blue
 * Ledger staff manage the plumbing.
 */

export type StoreOwnerView = {
  /** null until Blue Ledger has provisioned a web_stores row for this tenant. */
  store: {
    subdomain: string;
    customDomain: string | null;
    domainStatus: string;
    status: string;
    currency: string;
    fulfilmentLocationId: string | null;
    /** Read-only for the tenant — which template their store renders with (admin-set). Lets the
     * POS show only the content fields that template actually uses. */
    templateId: string;
    themeJson: Prisma.JsonValue;
    deliveryJson: Prisma.JsonValue;
    paymentOptionsJson: Prisma.JsonValue;
    /** website price markup { markupPercent, roundTo } — lib/web-pricing.ts */
    pricing: WebPricing;
  } | null;
  /** Always-works subdomain URL (preview + fallback). */
  previewUrl: string | null;
  /** The real domain, only once DNS is verified LIVE. */
  liveUrl: string | null;
  /** Whether product photos can be uploaded yet (R2 credentials present on the server). */
  imageUploadsEnabled: boolean;
  publishedCount: number;
  activeProductCount: number;
};

/** The shop's preview (subdomain) and live (custom domain, once LIVE) addresses. */
export function buildStoreUrls(subdomain: string, customDomain: string | null, domainStatus: string) {
  const base = env.STOREFRONT_BASE_DOMAIN;
  const scheme = base.startsWith("localhost") ? "http" : "https";
  return {
    previewUrl: `${scheme}://${subdomain}.${base}`,
    liveUrl: customDomain && domainStatus === "LIVE" ? `https://${customDomain}` : null,
  };
}

async function loadView(tenantId: string): Promise<StoreOwnerView> {
  // web_stores is a NON-RLS routing table (looked up by domain before any tenant context exists) —
  // bare client, filtered explicitly by tenantId, same as every other pre-context lookup.
  const store = await prisma.webStore.findUnique({ where: { tenantId } });

  const counts = await withTenantContext(tenantId, async (tx) => {
    const [publishedCount, activeProductCount] = await Promise.all([
      tx.product.count({ where: { publishedOnline: true, isRawMaterial: false, status: "active" } }),
      tx.product.count({ where: { status: "active" } }),
    ]);
    return { publishedCount, activeProductCount };
  });

  if (!store) {
    return {
      store: null,
      previewUrl: null,
      liveUrl: null,
      imageUploadsEnabled: isR2Configured(),
      ...counts,
    };
  }

  const { previewUrl, liveUrl } = buildStoreUrls(store.subdomain, store.customDomain, store.domainStatus);
  return {
    store: {
      subdomain: store.subdomain,
      customDomain: store.customDomain,
      domainStatus: store.domainStatus,
      status: store.status,
      currency: store.currency,
      fulfilmentLocationId: store.fulfilmentLocationId,
      templateId: readTemplateId(store.templateId),
      themeJson: store.themeJson,
      deliveryJson: store.deliveryJson,
      paymentOptionsJson: store.paymentOptionsJson,
      pricing: readWebPricing(store.pricingJson),
    },
    previewUrl,
    liveUrl,
    imageUploadsEnabled: isR2Configured(),
    ...counts,
  };
}

export function getStoreForDevice(tenantId: string): Promise<StoreOwnerView> {
  return loadView(tenantId);
}

export async function updateStoreConfig(
  tenantId: string,
  input: StoreConfigUpdateInput,
): Promise<StoreOwnerView> {
  const store = await prisma.webStore.findUnique({ where: { tenantId }, select: { tenantId: true } });
  if (!store) {
    throw new HttpError(404, "Your online store hasn't been set up yet — contact Blue Ledger support.");
  }

  const data: Prisma.WebStoreUpdateInput = {};
  if (input.themeJson !== undefined) data.themeJson = input.themeJson as Prisma.InputJsonValue;
  if (input.deliveryJson !== undefined) data.deliveryJson = input.deliveryJson as Prisma.InputJsonValue;
  if (input.paymentOptionsJson !== undefined) {
    data.paymentOptionsJson = input.paymentOptionsJson as Prisma.InputJsonValue;
  }
  if (input.pricingJson !== undefined) data.pricingJson = input.pricingJson;

  await prisma.webStore.update({ where: { tenantId }, data });
  return loadView(tenantId);
}

export async function uploadImage(
  tenantId: string,
  input: ProductImageUploadInput,
): Promise<UploadedImage> {
  const raw = Buffer.from(input.dataBase64, "base64");
  return uploadProductImage(tenantId, input.productId, raw, input.productName);
}

export async function deleteImage(
  _tenantId: string,
  input: ProductImageDeleteInput,
): Promise<{ ok: true }> {
  await deleteStoredImage(input.url);
  return { ok: true };
}

// --- Trylist theme (storefront look) ------------------------------------------------------------

async function requireStore(tenantId: string): Promise<Prisma.JsonValue> {
  const store = await prisma.webStore.findUnique({ where: { tenantId }, select: { themeJson: true } });
  if (!store) {
    throw new HttpError(404, "Your online store hasn't been set up yet — contact Blue Ledger support.");
  }
  return store.themeJson;
}

function asObject(json: Prisma.JsonValue): Record<string, unknown> {
  return json && typeof json === "object" && !Array.isArray(json) ? { ...(json as Record<string, unknown>) } : {};
}

/** Deep-merges a partial Trylist theme into web_stores.themeJson. `story` replaces wholesale;
 * `null` on any field (incl. a categoryImages entry) clears it. Stamps `name: "trylist"`. */
export async function updateTheme(tenantId: string, input: ThemeUpdateInput): Promise<StoreOwnerView> {
  const current = asObject(await requireStore(tenantId));
  const merged = mergeTheme(current, { name: "trylist", ...(input as Record<string, unknown>) });
  await prisma.webStore.update({
    where: { tenantId },
    data: { themeJson: merged as Prisma.InputJsonValue },
  });
  return loadView(tenantId);
}

/** Uploads a theme decoration image to R2 and returns its URLs. The desktop then writes the URL
 * into the theme via updateTheme — this endpoint never touches themeJson itself (keeps story-row
 * reordering etc. entirely client-side). */
export async function uploadThemeAsset(
  tenantId: string,
  input: ThemeImageUploadInput,
): Promise<UploadedImage> {
  const raw = Buffer.from(input.dataBase64, "base64");
  return uploadThemeImage(tenantId, input.slot, raw);
}

// --- Delivery methods (storefront checkout options) -------------------------------------------

export type DeliveryMethod = {
  id: string;
  name: string;
  description: string | null;
  priceCents: number;
  sortOrder: number;
  active: boolean;
};

const DELIVERY_ORDER = [
  { sortOrder: "asc" as const },
  { priceCents: "asc" as const },
  { name: "asc" as const },
];

function toDeliveryMethod(r: {
  id: string;
  name: string;
  description: string | null;
  priceCents: number;
  sortOrder: number;
  active: boolean;
}): DeliveryMethod {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    priceCents: r.priceCents,
    sortOrder: r.sortOrder,
    active: r.active,
  };
}

/** Every method (active or not), in display order — the POS editor list. */
export function listDeliveryMethods(tenantId: string): Promise<DeliveryMethod[]> {
  return withTenantContext(tenantId, async (tx) => {
    const rows = await tx.webDeliveryMethod.findMany({ orderBy: DELIVERY_ORDER });
    return rows.map(toDeliveryMethod);
  });
}

export function createDeliveryMethod(
  tenantId: string,
  input: DeliveryMethodCreateInput,
): Promise<DeliveryMethod[]> {
  return withTenantContext(tenantId, async (tx) => {
    const max = await tx.webDeliveryMethod.aggregate({ _max: { sortOrder: true } });
    await tx.webDeliveryMethod.create({
      data: {
        tenantId,
        name: input.name,
        description: input.description ?? null,
        priceCents: input.priceCents,
        sortOrder: input.sortOrder ?? (max._max.sortOrder ?? 0) + 1,
        active: input.active ?? true,
      },
    });
    const rows = await tx.webDeliveryMethod.findMany({ orderBy: DELIVERY_ORDER });
    return rows.map(toDeliveryMethod);
  });
}

export function updateDeliveryMethod(
  tenantId: string,
  input: DeliveryMethodUpdateInput,
): Promise<DeliveryMethod[]> {
  return withTenantContext(tenantId, async (tx) => {
    const { id, ...rest } = input;
    const data: Record<string, unknown> = {};
    if (rest.name !== undefined) data.name = rest.name;
    if (rest.description !== undefined) data.description = rest.description ?? null;
    if (rest.priceCents !== undefined) data.priceCents = rest.priceCents;
    if (rest.sortOrder !== undefined) data.sortOrder = rest.sortOrder;
    if (rest.active !== undefined) data.active = rest.active;
    // updateMany (not update): a bad id (another tenant, deleted row) is a silent no-op under RLS,
    // never a P2025 throw.
    await tx.webDeliveryMethod.updateMany({ where: { id }, data });
    const rows = await tx.webDeliveryMethod.findMany({ orderBy: DELIVERY_ORDER });
    return rows.map(toDeliveryMethod);
  });
}

export function deleteDeliveryMethod(tenantId: string, id: string): Promise<DeliveryMethod[]> {
  return withTenantContext(tenantId, async (tx) => {
    await tx.webDeliveryMethod.deleteMany({ where: { id } });
    const rows = await tx.webDeliveryMethod.findMany({ orderBy: DELIVERY_ORDER });
    return rows.map(toDeliveryMethod);
  });
}

/** Rewrites sortOrder to match the given id order. */
export function reorderDeliveryMethods(
  tenantId: string,
  orderedIds: string[],
): Promise<DeliveryMethod[]> {
  return withTenantContext(tenantId, async (tx) => {
    await Promise.all(
      orderedIds.map((id, i) =>
        tx.webDeliveryMethod.updateMany({ where: { id }, data: { sortOrder: i } }),
      ),
    );
    const rows = await tx.webDeliveryMethod.findMany({ orderBy: DELIVERY_ORDER });
    return rows.map(toDeliveryMethod);
  });
}
