import { z } from "zod";
import { webPricingSchema } from "../lib/web-pricing.js";
import { COLOR_ROLES, STOREFRONT_TEMPLATE_IDS } from "../lib/storefront-templates.js";

/** GET /shop/catalog query. Cursor-less offset paging is fine here — a public catalog is small
 * (hundreds to low thousands of published products) and the storefront renders category pages, not
 * an infinite feed. */
export const catalogQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(60).default(24),
  categoryId: z.string().trim().min(1).optional(),
  search: z.string().trim().min(1).max(120).optional(),
  /** exact brand (case-insensitive), e.g. "Samsung" */
  brand: z.string().trim().min(1).max(60).optional(),
  /** "featured" = the long-standing default (name A→Z). Price sorts use the price shoppers see
   * (online override, else the selling price). */
  sort: z.enum(["featured", "price-asc", "price-desc", "newest"]).default("featured"),
  minPriceCents: z.coerce.number().int().min(0).max(1_000_000_000_00).optional(),
  maxPriceCents: z.coerce.number().int().min(0).max(1_000_000_000_00).optional(),
});

export type CatalogQuery = z.infer<typeof catalogQuerySchema>;

// --- Admin (dashboard onboarding — /tenants/:id/shop) ---------------------------------------------

/** A subdomain label: lowercase letters, digits, hyphens; can't start/end with a hyphen. */
const subdomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(40)
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "Use lowercase letters, digits and hyphens only");

/** A bare hostname, e.g. "shop.acme.co.ke" — no scheme, no path, no port. */
const hostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(4)
  .max(253)
  .regex(/^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/, "Enter a domain like shop.acme.co.ke");

const currencySchema = z.string().trim().toUpperCase().min(2).max(5);

const templateIdSchema = z.enum(STOREFRONT_TEMPLATE_IDS);

/** "#rrggbb" — lower-cased so the stored value is canonical. */
const hexColorSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^#[0-9a-f]{6}$/, "Use a 6-digit hex colour like #d71920");

/** Brand-colour overrides. A role that's absent or null falls back to the template default — the
 * object REPLACES the stored one wholesale (it's tiny, and "reset to default" is just omitting it). */
const themeColorsSchema = z
  .object(Object.fromEntries(COLOR_ROLES.map((r) => [r, hexColorSchema.nullish()])) as Record<
    (typeof COLOR_ROLES)[number],
    z.ZodOptional<z.ZodNullable<typeof hexColorSchema>>
  >)
  .strict();

export const shopProvisionSchema = z.object({
  subdomain: subdomainSchema,
  currency: currencySchema.optional(),
  fulfilmentLocationId: z.string().trim().min(1).nullish(),
  customDomain: hostnameSchema.optional(),
  templateId: templateIdSchema.optional(),
  themeColors: themeColorsSchema.optional(),
});

export const shopUpdateSchema = z
  .object({
    subdomain: subdomainSchema.optional(),
    currency: currencySchema.optional(),
    fulfilmentLocationId: z.string().trim().min(1).nullish(),
    status: z.enum(["DRAFT", "LIVE", "SUSPENDED"]).optional(),
    // Look & feel — admin-only (this schema is only reachable from the SUPER_ADMIN dashboard route).
    templateId: templateIdSchema.optional(),
    themeColors: themeColorsSchema.optional(),
    // Website price markup (lib/web-pricing.ts) — also settable by the tenant from the POS.
    pricing: webPricingSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

export const shopDomainSchema = z.object({
  // null clears the custom domain and drops back to the subdomain-only setup.
  // stored bare ("www." dropped) — the www twin is added to Netlify and served automatically
  customDomain: hostnameSchema.transform((h) => h.replace(/^www./, "")).nullable(),
});

export type ShopProvisionInput = z.infer<typeof shopProvisionSchema>;
export type ShopUpdateInput = z.infer<typeof shopUpdateSchema>;
export type ShopDomainInput = z.infer<typeof shopDomainSchema>;

// --- Store owner (desktop POS — /shop-admin, device-authed) --------------------------------------
//
// The tenant runs their own online store from the POS "Online Store" tab. Publish state and
// online price/description overrides are plain synced Product columns (written locally, carried by
// the normal sync engine) — they need NO endpoint here. This surface only covers the two things
// sync can't do: pushing image *bytes* to object storage, and reading/writing the cloud-only
// `web_stores` look/delivery/payment config.

/** A free-form JSON config blob (themeJson / deliveryJson / paymentOptionsJson on web_stores).
 * Bounded to keep a single row sane; the storefront is the only reader and treats it defensively. */
const jsonBlobSchema = z.record(z.string(), z.unknown());

export const storeConfigUpdateSchema = z
  .object({
    themeJson: jsonBlobSchema.optional(),
    deliveryJson: jsonBlobSchema.optional(),
    paymentOptionsJson: jsonBlobSchema.optional(),
    pricingJson: webPricingSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

export const productImageUploadSchema = z.object({
  productId: z.string().trim().min(1).max(64),
  filename: z.string().trim().min(1).max(255),
  // Used only to build a human-readable, SEO-friendly object key
  // (`<slug>-<shortid>.webp`). Optional so an older desktop still works.
  productName: z.string().trim().min(1).max(200).optional(),
  // base64 of a ≤5 MB file inflates to ~6.9 MB of text; 9 MB ceiling leaves headroom for the
  // JSON envelope under the route's dedicated 12 MB body limit.
  dataBase64: z.string().min(1).max(9_000_000),
});

export const productImageDeleteSchema = z.object({
  // Optional: the same endpoint deletes theme decoration images too (URL is all it needs).
  productId: z.string().trim().min(1).max(64).optional(),
  url: z.string().trim().url().max(2048),
});

// --- Trylist theme (storefront look — /shop-admin/theme/*) ----------------------------------------

const themeCtaSchema = z
  .object({
    label: z.string().trim().max(60).nullish(),
    href: z.string().trim().max(500).nullish(),
  })
  .strict()
  .nullish();

const themeStoryRowSchema = z
  .object({
    imageUrl: z.string().trim().max(2048).nullish(),
    title: z.string().trim().max(120).nullish(),
    body: z.string().trim().max(600).nullish(),
    ctaLabel: z.string().trim().max(60).nullish(),
    ctaHref: z.string().trim().max(500).nullish(),
  })
  .strict();

const themeProductSectionSchema = z
  .object({
    title: z.string().trim().max(80).nullish(),
    categoryId: z.string().trim().max(64).nullish(),
    ctaLabel: z.string().trim().max(60).nullish(),
  })
  .strict();

/** Hero right-rail tile 1 (red, "Deal of the week" — that label itself is static, never editable).
 * priceCents/offerPriceCents drive an auto-calculated discount badge storefront-side (see
 * NEXT/storefront DealTile.tsx) — deliberately NOT storing a pre-computed percentage here, same
 * "derive, don't store" reasoning as every price computation elsewhere in this codebase. */
const themeDealTileSchema = z
  .object({
    title: z.string().trim().max(120).nullish(),
    // ≤ 1,000,000.00 in cents — same sane ceiling as deliveryMethodCreateSchema.priceCents.
    priceCents: z.number().int().min(0).max(100_000_000).nullish(),
    offerPriceCents: z.number().int().min(0).max(100_000_000).nullish(),
    ctaLabel: z.string().trim().max(60).nullish(),
    ctaHref: z.string().trim().max(500).nullish(),
    imageUrl: z.string().trim().max(2048).nullish(),
  })
  .strict();

/** Hero right-rail tile 2 (cream/grey) — a single featured category highlight, not a live
 * category filter (categoryLabel is free text, same as every other theme copy field). */
const themeTradeTileSchema = z
  .object({
    categoryLabel: z.string().trim().max(60).nullish(),
    title: z.string().trim().max(120).nullish(),
    description: z.string().trim().max(400).nullish(),
    ctaLabel: z.string().trim().max(60).nullish(),
    ctaHref: z.string().trim().max(500).nullish(),
    imageUrl: z.string().trim().max(2048).nullish(),
  })
  .strict();

/** Partial Trylist theme — deep-merged into web_stores.themeJson (see lib/trylist-theme.ts).
 * Hero/story/category *images* are set via /shop-admin/theme/upload + this endpoint (the desktop
 * uploads, gets a URL, then sends it here). `null` on any field clears it. */
// NOT .strict() at the top level — the device sends `{ tenantId, deviceId, ...patch }` and those
// two must be stripped, not rejected (requireDevice already validated them). Unknown *theme* keys
// are still caught by the nested .strict() objects.
const themeBrandSchema = z
  .object({
    logoImageUrl: z.string().trim().max(2048).nullish(),
    nameLine1: z.string().trim().max(40).nullish(),
    nameLine2: z.string().trim().max(40).nullish(),
  })
  .strict();

const themeTopBarSchema = z
  .object({
    announcement: z.string().trim().max(120).nullish(),
  })
  .strict();

/** Contact pop-up channels — numbers/handles as free text (normalised storefront-side). */
const themeContactSchema = z
  .object({
    whatsappSalesLabel: z.string().trim().max(60).nullish(),
    whatsappSalesNumber: z.string().trim().max(30).nullish(),
    whatsappSupportLabel: z.string().trim().max(60).nullish(),
    whatsappSupportNumber: z.string().trim().max(30).nullish(),
    email: z.string().trim().max(200).nullish(),
    instagram: z.string().trim().max(80).nullish(),
    facebook: z.string().trim().max(80).nullish(),
  })
  .strict();

/** Icons a trust-bar item may use — the storefront maps each key to its own icon set. */
export const TRUST_ICONS = ["truck", "shield", "phone", "returns", "card", "clock", "support", "tag", "zap", "star"] as const;

/** "Top brands" strip entry — a name (always shown if there's no logo), optional logo + link. */
const themeBrandLogoSchema = z
  .object({
    name: z.string().trim().min(1).max(40),
    logoUrl: z.string().trim().max(2048).nullish(),
    href: z.string().trim().max(500).nullish(),
  })
  .strict();

/** One trust-bar cell (e.g. truck · "Free Delivery" · "On selected items"). */
const themeTrustItemSchema = z
  .object({
    icon: z.enum(TRUST_ICONS),
    title: z.string().trim().min(1).max(40),
    subtitle: z.string().trim().max(60).nullish(),
  })
  .strict();

// --- Adia-only page content (themeJson.adia) — mirrors NEXT/storefront templates/adia/content.ts.
// Template-specific on purpose: only the Adia template reads it. Every text is optional (the
// storefront falls back to Adia's defaults); lists replace wholesale.
const t = (max: number) => z.string().trim().max(max).nullish();
const url = t(2048);
const adiaLinkSchema = z.object({ label: t(40), href: t(500) }).strict().nullish();
const adiaRowSchema = z
  .object({ enabled: z.boolean().nullish(), title: t(60), subtitle: t(120), categoryId: t(80), ctaLabel: t(30) })
  .strict();
const adiaPromoSchema = z
  .object({
    title: z.string().trim().min(1).max(60),
    subtitle: t(120),
    badge: t(40),
    imageUrl: url,
    cta: adiaLinkSchema,
    tone: z.enum(["light", "dark", "brand"]).nullish(),
  })
  .strict();
export const adiaThemeSchema = z
  .object({
    topStrip: z.object({ enabled: z.boolean().nullish(), label: t(40), highlight: t(60), cta: adiaLinkSchema }).strict().optional(),
    socials: z
      .object({ facebook: t(300), instagram: t(300), tiktok: t(300), youtube: t(300), x: t(300), whatsapp: t(300) })
      .strict()
      .optional(),
    heroSlides: z
      .array(
        z
          .object({
            imageUrl: url,
            eyebrow: t(40),
            title: t(80),
            subtitle: t(80),
            body: t(200),
            cta: adiaLinkSchema,
            badgeLabel: t(20),
            badgeValue: t(12),
            note: t(80),
          })
          .strict(),
      )
      .max(5)
      .optional(),
    categories: z
      .object({
        enabled: z.boolean().nullish(),
        title: t(60),
        subtitle: t(120),
        ctaLabel: t(30),
        tiles: z.array(z.object({ categoryId: z.string().trim().min(1).max(80), title: t(40), subtitle: t(60), imageUrl: url }).strict()).max(6).optional(),
      })
      .strict()
      .optional(),
    bestSellers: adiaRowSchema.optional(),
    promosA: z.array(adiaPromoSchema).max(3).optional(),
    hotDeals: adiaRowSchema.extend({ endsAt: t(40) }).strict().optional(),
    promosB: z.array(adiaPromoSchema).max(3).optional(),
    latestArrivals: adiaRowSchema.optional(),
    spaces: z
      .object({
        enabled: z.boolean().nullish(),
        title: t(60),
        subtitle: t(120),
        items: z.array(z.object({ title: z.string().trim().min(1).max(40), subtitle: t(80), imageUrl: url, categoryId: t(80) }).strict()).max(4).optional(),
      })
      .strict()
      .optional(),
    topDeals: adiaRowSchema.optional(),
    collections: z
      .object({
        enabled: z.boolean().nullish(),
        title: t(60),
        subtitle: t(120),
        ctaLabel: t(30),
        ctaHref: t(500),
        items: z
          .array(
            z
              .object({
                title: z.string().trim().min(1).max(60),
                subtitle: t(100),
                badge: t(40),
                priceText: t(30),
                oldPriceText: t(30),
                imageUrl: url,
                cta: adiaLinkSchema,
              })
              .strict(),
          )
          .max(3)
          .optional(),
      })
      .strict()
      .optional(),
    brands: z.object({ enabled: z.boolean().nullish(), title: t(60), subtitle: t(120) }).strict().optional(),
    newsletter: z
      .object({ enabled: z.boolean().nullish(), title: t(60), body: t(160), placeholder: t(40), buttonLabel: t(20), whatsappLabel: t(40) })
      .strict()
      .optional(),
    footer: z.object({ tagline: t(80), about: t(300) }).strict().optional(),
  })
  .strict();

export const themeUpdateSchema = z
  .object({
    name: z.literal("trylist").optional(),
    brand: themeBrandSchema.optional(),
    topBar: themeTopBarSchema.optional(),
    contact: themeContactSchema.optional(),
    hero: z
      .object({
        headline: z.string().trim().max(200).nullish(),
        sub: z.string().trim().max(400).nullish(),
        primaryCta: themeCtaSchema,
        secondaryCta: themeCtaSchema,
        shotImageUrl: z.string().trim().max(2048).nullish(),
        backgroundImageUrl: z.string().trim().max(2048).nullish(),
      })
      .strict()
      .optional(),
    story: z.array(themeStoryRowSchema).max(3).optional(),
    categoryImages: z.record(z.string().min(1).max(64), z.string().trim().max(2048).nullable()).optional(),
    headerImageUrl: z.string().trim().max(2048).nullish(),
    /** Footer description under the logo (Classic template). null/empty = none. */
    footerTagline: z.string().trim().max(400).nullish(),
    /** The shop's own sales terms (structured choices, not free text) — drive the storefront's
     * Returns, Delivery, Terms of sale and Privacy pages. null = no policy pages. */
    policies: z
      .object({
        returnDays: z.number().int().min(0).max(365),
        returnScope: z.enum(["faulty_or_wrong", "any_reason", "none"]),
        refund: z.enum(["exchange_or_credit", "original_method", "customer_choice"]),
        delivery: z.enum(["courier_cost_agreed", "local_only", "flat_rates"]),
        freeDeliveryArea: z.string().trim().max(80).nullish(),
        payments: z.array(z.enum(["mpesa", "cash", "card", "bank"])).max(4),
      })
      .strict()
      .nullish(),
    productSections: z.array(themeProductSectionSchema).max(6).optional(),
    dealTile: themeDealTileSchema.optional(),
    tradeTile: themeTradeTileSchema.optional(),
    // Lists replace wholesale (send the full list; [] = back to the template's defaults).
    brands: z.array(themeBrandLogoSchema).max(24).optional(),
    trustBar: z.array(themeTrustItemSchema).max(4).optional(),
    /** Adia template's own page content (see adiaThemeSchema). */
    adia: adiaThemeSchema.optional(),
  })
  .refine(
    (v) =>
      ["name", "brand", "topBar", "contact", "hero", "story", "categoryImages", "headerImageUrl", "productSections", "dealTile", "tradeTile", "brands", "trustBar", "footerTagline", "policies", "adia"].some(
        (k) => k in v,
      ),
    "Nothing to update",
  );

export const themeImageUploadSchema = z.object({
  // Only shapes the object-key filename (hero-shot / hero-background / story / category-<id>).
  slot: z.string().trim().min(1).max(80),
  filename: z.string().trim().min(1).max(255),
  dataBase64: z.string().min(1).max(9_000_000),
});

// --- Delivery methods (storefront checkout options — /shop-admin/delivery/*) ----------------------

export const deliveryMethodCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullish(),
  // ≤ 1,000,000.00 in cents — a sane ceiling, not a real limit anyone hits.
  priceCents: z.coerce.number().int().min(0).max(100_000_000),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
  active: z.boolean().optional(),
});

export const deliveryMethodUpdateSchema = deliveryMethodCreateSchema
  .partial()
  .extend({ id: z.string().trim().min(1).max(64) })
  .refine((v) => Object.keys(v).length > 1, "Nothing to update");

export const deliveryMethodDeleteSchema = z.object({ id: z.string().trim().min(1).max(64) });

export const deliveryReorderSchema = z.object({
  orderedIds: z.array(z.string().trim().min(1).max(64)).min(1).max(300),
});

// --- Online orders (storefront checkout → POS inbox) ---------------------------------------------

/** NEW is shown as "Pending". See services/shop-order-service.ts ORDER_FLOWS for the step order. */
export const ONLINE_ORDER_STATUSES = [
  "NEW",
  "CONFIRMED",
  "READY",
  "PICKED_UP",
  "SHIPPED",
  "DELIVERED",
  "COMPLETED",
  "CANCELLED",
] as const;

/** POST /shop/orders — only ids + quantities are trusted from the shopper; every price, name and
 * the delivery fee are re-read server-side. */
export const shopOrderCreateSchema = z.object({
  customerName: z.string().trim().min(2, "Enter your name").max(120),
  customerPhone: z
    .string()
    .trim()
    .max(30)
    .refine((v) => v.replace(/\D/g, "").length >= 9, "Enter a valid phone number"),
  customerEmail: z.string().trim().email("Enter a valid email").max(200).nullish().or(z.literal("")),
  deliveryAddress: z.string().trim().max(500).nullish(),
  notes: z.string().trim().max(1000).nullish(),
  deliveryMethodId: z.string().trim().max(64).nullish(),
  /** "mpesa" = pay now by STK push, "card" = pay now through the shop's Pesapal (only where the shop
   * offers them); anything else / absent = pay
   * later ("to_be_arranged"). "pay_on_delivery" is accepted from older storefront builds. */
  paymentMethod: z.enum(["to_be_arranged", "pay_on_delivery", "mpesa", "card"]).optional(),
  /** Customer collects from the shop, or wants it delivered (address required then). */
  deliveryType: z.enum(["pickup", "delivery"]).default("delivery"),
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1).max(64),
        /** a shared-stock variant's key (lib/variants.ts) — priced + validated server-side */
        variantKey: z.string().trim().min(1).max(40).nullish(),
        qty: z.number().int().min(1).max(999),
      }),
    )
    .min(1, "Your cart is empty")
    .max(100),
});

/** POST /shop/newsletter — the website's newsletter box. */
export const newsletterSignupSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(200),
});

export const orderListSchema = z.object({
  status: z.enum([...ONLINE_ORDER_STATUSES, "ALL"]).default("ALL"),
  /** several statuses at once (a POS tab like "Ready / shipped") — wins over `status` when given */
  statuses: z.array(z.enum(ONLINE_ORDER_STATUSES)).min(1).max(ONLINE_ORDER_STATUSES.length).optional(),
  /** order number ("WEB-0012" / "12"), customer name, phone or email */
  search: z.string().trim().max(120).optional(),
  /** placed on/after `from` and before `to` (ISO instants — the POS turns local dates into them) */
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(30),
});

/** Who on the POS did it — shown in the order's history. */
const actorName = z.string().trim().max(120).nullish();

/** Stock a POS took out of a branch for an order (OnlineOrder.stockHoldJson, minus heldAt). */
const stockHoldInput = z.object({
  locationId: z.string().trim().min(1).max(80),
  items: z
    .array(z.object({ productId: z.string().trim().min(1).max(64), qty: z.number().int().min(1).max(100_000) }))
    .max(200),
});

export const orderStatusSchema = z.object({
  id: z.string().trim().min(1).max(64),
  status: z.enum(ONLINE_ORDER_STATUSES),
  /** SHIPPED only: the rider taking it (a POS rider id + display name), optional */
  riderId: z.string().trim().min(1).max(80).nullish(),
  riderName: z.string().trim().min(1).max(150).nullish(),
  /** Stock the POS just took out for this order (sent when confirming). Kept only if the order had
   * no hold yet — the response's holdAccepted says whether it was, so a losing till gives it back. */
  stockHold: stockHoldInput.nullish(),
  actorName,
});

/** POST /shop-admin/orders/payment/add — the POS validated the method locally (it owns them). */
export const orderPaymentAddSchema = z.object({
  id: z.string().trim().min(1).max(64),
  paymentMethodId: z.string().trim().min(1).max(80),
  paymentMethodName: z.string().trim().min(1).max(120),
  amountCents: z.number().int().min(1).max(100_000_000_000),
  reference: z.string().trim().min(1).max(120).nullish(),
  notes: z.string().trim().max(500).nullish(),
  receivedBy: z.string().trim().min(1).max(80),
  receivedByName: z.string().trim().min(1).max(120),
});

export const orderPaymentRemoveSchema = z.object({
  id: z.string().trim().min(1).max(64),
  paymentId: z.string().trim().min(1).max(80),
  actorName,
});

/** POST /shop-admin/orders/refund — money given back to the customer. With paymentId: that recorded
 * payment is refunded (taken off the order). Without: money that never landed on the order (paid
 * online after it was already paid / completed, or above the balance) — amountCents is required. */
export const orderRefundSchema = z.object({
  id: z.string().trim().min(1).max(64),
  paymentId: z.string().trim().min(1).max(80).optional(),
  amountCents: z.number().int().positive().max(1_000_000_000).optional(),
  /** how it went back: "M-Pesa", "Cash", "Pesapal refund"… */
  method: z.string().trim().min(1).max(80),
  /** the refund's own reference (reversal / transaction code), if any */
  reference: z.string().trim().max(80).nullish(),
  actorName,
});

/** POST /shop-admin/orders/items — new quantities for the order's existing lines (a line left out is
 * removed). Prices stay as ordered. Only while pending/confirmed and nothing has been paid. */
export const orderItemsEditSchema = z.object({
  id: z.string().trim().min(1).max(64),
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1).max(64),
        variantKey: z.string().trim().min(1).max(40).nullish(),
        qty: z.number().int().min(1).max(999),
      }),
    )
    .min(1, "An order needs at least one item — cancel it instead")
    .max(100),
  /** a confirmed order's re-taken hold (the POS already moved the stock) + the hold it replaced */
  stockHold: stockHoldInput.nullish(),
  replacesHeldAt: z.string().trim().max(40).nullish(),
  actorName,
});

/** POST /shop-admin/orders/fulfilment — switch between pick-up and delivery before it's dispatched. */
export const orderFulfilmentSchema = z.object({
  id: z.string().trim().min(1).max(64),
  deliveryType: z.enum(["pickup", "delivery"]),
  deliveryAddress: z.string().trim().max(500).nullish(),
  deliveryMethodId: z.string().trim().max(64).nullish(),
  actorName,
});

export const orderGetSchema = z.object({ id: z.string().trim().min(1).max(64) });

/** POST /shop-admin/orders/link-sale — the POS rang this order up as a (local) sale. */
export const orderLinkSaleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  saleId: z.string().trim().min(1).max(80),
  receiptNumber: z.string().trim().min(1).max(40).nullish(),
  actorName,
});

export const orderSeenSchema = z.object({ ids: z.array(z.string().trim().min(1).max(64)).max(200).optional() });

/** GET /shop/orders/:token and its Pay now — the order's unguessable publicToken. */
export const shopOrderTokenSchema = z.string().uuid("Order not found");

/** POST /shop/orders/:token/pay/mpesa */
export const shopOrderPayMpesaSchema = z.object({
  phone: z
    .string()
    .trim()
    .max(20)
    .refine((v) => /^(?:\+?254|0)?[17]\d{8}$/.test(v.replace(/[\s-]/g, "")), "Enter your M-Pesa phone number, e.g. 0712 345 678"),
});

export type ShopOrderCreateInput = z.infer<typeof shopOrderCreateSchema>;
export type OrderListInput = z.infer<typeof orderListSchema>;
export type OrderStatusInput = z.infer<typeof orderStatusSchema>;
export type OrderLinkSaleInput = z.infer<typeof orderLinkSaleSchema>;
export type OrderPaymentAddInput = z.infer<typeof orderPaymentAddSchema>;
export type OrderPaymentRemoveInput = z.infer<typeof orderPaymentRemoveSchema>;
export type OrderRefundInput = z.infer<typeof orderRefundSchema>;
export type OrderFulfilmentInput = z.infer<typeof orderFulfilmentSchema>;
export type OrderItemsEditInput = z.infer<typeof orderItemsEditSchema>;

export type StoreConfigUpdateInput = z.infer<typeof storeConfigUpdateSchema>;
export type ProductImageUploadInput = z.infer<typeof productImageUploadSchema>;
export type ProductImageDeleteInput = z.infer<typeof productImageDeleteSchema>;
export type ThemeUpdateInput = z.infer<typeof themeUpdateSchema>;
export type ThemeImageUploadInput = z.infer<typeof themeImageUploadSchema>;
export type DeliveryMethodCreateInput = z.infer<typeof deliveryMethodCreateSchema>;
export type DeliveryMethodUpdateInput = z.infer<typeof deliveryMethodUpdateSchema>;
