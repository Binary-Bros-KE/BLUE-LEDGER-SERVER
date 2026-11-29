import { app } from "./app.js";
import { env } from "./env.js";
import { startBillingScheduler } from "./lib/billing-scheduler.js";
import { startDropshipScheduler } from "./lib/dropship-scheduler.js";
import { startOnlinePaymentScheduler } from "./lib/online-payment-scheduler.js";
import { sealStoredCredentials } from "./services/credential-sealing-service.js";

app.listen(env.PORT, () => {
  console.log(`Blue Ledger API listening on http://localhost:${env.PORT}`);
});

startBillingScheduler();
startDropshipScheduler();
startOnlinePaymentScheduler();
void sealStoredCredentials();
