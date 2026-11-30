import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGINS: z
    .string()
    .min(1)
    .transform((value) => value.split(",").map((origin) => origin.trim()).filter(Boolean)),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  TENANT_DB_HOST: z.string().min(1).default("localhost"),
  TENANT_DB_PORT: z.coerce.number().int().positive().default(5432),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  // Seals payment credentials at rest (lib/secret-box.ts). Optional — falls back to JWT_SECRET. Never
  // change whichever is in use without re-saving every till / Pesapal account first.
  CREDENTIALS_KEY: z.string().min(32).optional(),
  // The one place a share-link's own domain is known — where the public "view this document"
  // page (the SHARE app) actually lives. Never hardcode this anywhere else.
  SHARE_APP_BASE_URL: z.string().min(1).default("http://localhost:3300"),
  // Where THIS server is reachable from the public internet — the only place the M-Pesa STK push
  // callback URL is built from (Safaricom's servers POST the result here; a desktop app on a
  // cashier's LAN has no public URL of its own, so this can never be anything else).
  SERVER_PUBLIC_URL: z.string().min(1).default("http://localhost:4000"),
  // Where built DESKTOP release artifacts (the NSIS installer, its .blockmap, and electron-
  // updater's own latest.yml manifest) get manually copied to after each `npm run dist:win` —
  // served as plain static files (see app.ts), which is all electron-updater's "generic" provider
  // needs. Relative paths resolve against SERVER's own working directory.
  RELEASES_DIR: z.string().min(1).default("./releases"),
  // Pesapal (Card/PayPal) platform-billing credentials — one shared Blue Ledger merchant account,
  // unlike M-Pesa's per-Outlet OutletMpesaSettings, so these live here rather than in the DB. The
  // IPN/callback URLs are deliberately NOT separate env vars — both are built from SERVER_PUBLIC_URL
  // above, same as the M-Pesa callback URL, so there's one less thing to keep in sync when the
  // server moves.
  PESAPAL_CONSUMER_KEY: z.string().min(1, "PESAPAL_CONSUMER_KEY is required"),
  PESAPAL_CONSUMER_SECRET: z.string().min(1, "PESAPAL_CONSUMER_SECRET is required"),
  // NOT z.coerce.boolean() — that does a plain JS Boolean(value), so the STRING "false" (truthy,
  // non-empty) coerces to `true`. Found live: PESAPAL_DEBUG=false was silently routing live
  // credentials at Pesapal's SANDBOX endpoint, which rejected them outright.
  PESAPAL_DEBUG: z
    .string()
    .default("false")
    .transform((value) => value.toLowerCase() === "true"),
  // Filled in once, after calling POST /billing-pesapal/admin/register-ipn against this server's own
  // /billing-pesapal/ipn URL (see that route's own comment) — Pesapal requires an IPN be registered
  // and referenced by id on every order, and the id from a DIFFERENT project's IPN URL is useless here.
  PESAPAL_IPN_ID: z.string().min(1, "PESAPAL_IPN_ID is required — see billing-pesapal.ts's register-ipn route"),

  // --- E-commerce storefront (see ECOMMERCE-ARCHITECTURE.md) ---
  // The apex domain under which every store's preview/fallback subdomain lives —
  // `<web_stores.subdomain>.<STOREFRONT_BASE_DOMAIN>`. The real per-shop custom domain is matched
  // separately (web_stores.customDomain). resolveLiveStore (middleware/shop-tenant.ts) reads this.
  STOREFRONT_BASE_DOMAIN: z.string().min(1).default("localhost:3200"),
  // The hostname a client CNAMEs their own domain at (the storefront deployment). Shown in the
  // admin's "connect your domain" instructions, and what verifyDomain checks the CNAME resolves to.
  // Empty = skip the target check (any successful DNS resolution passes) — fine for early testing.
  STOREFRONT_PUBLIC_HOST: z.string().default(""),
  // Shared secret the NEXT/storefront deployment sends as `X-Storefront-Key` on every /shop call.
  // All shopper traffic reaches /shop from the storefront's own servers, so a per-IP limit there
  // would throttle every shop's shoppers together — requests carrying this key skip the /shop rate
  // limit; only direct callers (scripts/scrapers) are limited. Empty = no exemption (everyone limited).
  STOREFRONT_API_KEY: z.string().default(""),
  // Netlify API access for lib/netlify-hosting.ts — adds each shop's hostnames as domain aliases on
  // the storefront project so HTTPS works without a manual Netlify step. Token: Netlify → User
  // settings → Applications → Personal access tokens. Site id: the project's API ID, or its
  // "<name>.netlify.app" domain. Both empty = automation off (the dashboard says so).
  NETLIFY_API_TOKEN: z.string().default(""),
  NETLIFY_SITE_ID: z.string().default(""),
  // Cloudflare R2 for product images (§8). All optional until the P3 upload route ships — the
  // server must still boot for P0/P1 without an object store configured at all.
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().default("blueledger-shop-images"),
  R2_PUBLIC_BASE_URL: z.string().optional(),
  // Optional override of the S3 API endpoint. Default is `https://<accountId>.r2.cloudflarestorage.com`.
  // Set this to whatever Cloudflare shows as the bucket's "S3 API" host (minus the /bucket suffix)
  // if the account/bucket uses a jurisdiction-specific endpoint (e.g. `<id>.eu.r2.cloudflarestorage.com`).
  R2_ENDPOINT: z.string().optional(),

  // Web push for "new sale" notifications to Super Admins (services/sale-notification-service.ts).
  // Generate once with `npx web-push generate-vapid-keys`; never change them, or every phone has to
  // switch notifications on again. Unset = the feature reports itself unavailable.
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  // Who push services contact about this sender — a mailto: or https: URL. Defaults to SERVER_PUBLIC_URL.
  VAPID_SUBJECT: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment configuration:");
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
