import { isSealed, seal, sealTill } from "../lib/secret-box.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { prisma } from "../prisma.js";

/**
 * Seals payment credentials still stored in plain text (saved before lib/secret-box.ts existed).
 * Runs once at boot; idempotent — rows already sealed are skipped, so after the first run it only
 * reads. Never fails the boot: an error is logged and the plain rows keep working (open() reads them).
 */
export async function sealStoredCredentials(): Promise<void> {
  try {
    let sealed = 0;

    // Admin-dashboard outlet tills (Blue Ledger billing) — a registry table, bare client.
    for (const row of await prisma.outletMpesaSettings.findMany()) {
      if (isSealed(row.consumerSecret) && isSealed(row.passkey) && isSealed(row.consumerKey)) continue;
      await prisma.outletMpesaSettings.update({
        where: { id: row.id },
        data: sealTill({ consumerKey: row.consumerKey, consumerSecret: row.consumerSecret, passkey: row.passkey }),
      });
      sealed += 1;
    }

    // Stores' own Pesapal accounts — not RLS'd.
    for (const row of await prisma.webPesapalSettings.findMany()) {
      if (isSealed(row.consumerSecret)) continue;
      await prisma.webPesapalSettings.update({ where: { id: row.id }, data: { consumerSecret: seal(row.consumerSecret) } });
      sealed += 1;
    }

    // Storefront tills are RLS'd: one tenant context at a time.
    const tenants = await prisma.tenant.findMany({ select: { id: true } });
    for (const { id: tenantId } of tenants) {
      sealed += await withTenantContext(tenantId, async (tx) => {
        let n = 0;
        for (const row of await tx.mpesaTillSettings.findMany()) {
          if (isSealed(row.consumerSecret) && isSealed(row.passkey) && isSealed(row.consumerKey)) continue;
          await tx.mpesaTillSettings.update({
            where: { id: row.id },
            data: sealTill({ consumerKey: row.consumerKey, consumerSecret: row.consumerSecret, passkey: row.passkey }),
          });
          n += 1;
        }
        return n;
      });
    }

    if (sealed > 0) console.log(`[credential-sealing] sealed ${sealed} stored payment credential row(s)`);
  } catch (err) {
    console.error("[credential-sealing] failed (plain credentials keep working):", err);
  }
}
