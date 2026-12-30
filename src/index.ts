import { app } from "./app.js";
import { env } from "./env.js";
import { startBillingScheduler } from "./lib/billing-scheduler.js";
import { startDropshipScheduler } from "./lib/dropship-scheduler.js";
import { startOnlinePaymentScheduler } from "./lib/online-payment-scheduler.js";
import { startOrderReminderScheduler } from "./lib/order-reminder-scheduler.js";
import { startExchangeRateScheduler } from "./lib/exchange-rates.js";
import { startShiftScheduler } from "./lib/shift-scheduler.js";
import { startProductCatalogueScheduler } from "./lib/product-catalogue.js";
import { sealStoredCredentials } from "./services/credential-sealing-service.js";
import { prisma } from "./prisma.js";

/** pm2 runs several copies of this server in cluster mode (one per core it's given) and numbers them
 * NODE_APP_INSTANCE "0", "1", …; run directly (dev, tsx) it's unset. Requests go to whichever copy is
 * free, but the background sweeps and the boot-time credential sealing must run exactly once — two
 * copies sweeping together would double-bill, double-mirror and race each other. Copy 0 runs them. */
const isPrimaryCopy = process.env.NODE_APP_INSTANCE === undefined || process.env.NODE_APP_INSTANCE === "0";

const server = app.listen(env.PORT, () => {
  console.log(`Blue Ledger API listening on http://localhost:${env.PORT}${isPrimaryCopy ? " (runs the schedulers)" : ""}`);
});

if (isPrimaryCopy) {
  startBillingScheduler();
  startDropshipScheduler();
  startOnlinePaymentScheduler();
  startOrderReminderScheduler();
  startExchangeRateScheduler();
  startShiftScheduler();
  startProductCatalogueScheduler();
  void sealStoredCredentials();
}

/** `pm2 reload` restarts the copies one at a time; each is sent SIGINT and given pm2's kill_timeout to
 * stop. Stop accepting connections, let in-flight requests (a sync push batch can take seconds)
 * finish, then exit — so a deploy never cuts a request off mid-way. */
let shuttingDown = false;
function shutDown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: finishing in-flight requests, then exiting`);
  server.close(() => {
    void prisma.$disconnect().finally(() => process.exit(0));
  });
  // Keep-alive connections can hold close() open; don't outlive pm2's kill_timeout.
  setTimeout(() => process.exit(0), 9_000).unref();
}
process.on("SIGINT", () => shutDown("SIGINT"));
process.on("SIGTERM", () => shutDown("SIGTERM"));
