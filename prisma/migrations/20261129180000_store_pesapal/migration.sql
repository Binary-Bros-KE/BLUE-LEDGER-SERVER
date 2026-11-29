-- Storefront orders paid through the store's own Pesapal account (online payments phase 4).

CREATE TABLE "web_pesapal_settings" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "environment" TEXT NOT NULL DEFAULT 'production',
    "consumerKey" TEXT NOT NULL,
    "consumerSecret" TEXT NOT NULL,
    "ipnId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "web_pesapal_settings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "web_pesapal_settings_tenantId_key" ON "web_pesapal_settings"("tenantId");

CREATE TABLE "pesapal_order_payments" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "onlineOrderId" TEXT NOT NULL,
    "orderTrackingId" TEXT NOT NULL,
    "merchantReference" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "channel" TEXT,
    "confirmationCode" TEXT,
    "lastQueriedAt" TIMESTAMP(3),
    "appliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "pesapal_order_payments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "pesapal_order_payments_orderTrackingId_key" ON "pesapal_order_payments"("orderTrackingId");
CREATE UNIQUE INDEX "pesapal_order_payments_merchantReference_key" ON "pesapal_order_payments"("merchantReference");
CREATE INDEX "pesapal_order_payments_tenantId_idx" ON "pesapal_order_payments"("tenantId");
CREATE INDEX "pesapal_order_payments_onlineOrderId_idx" ON "pesapal_order_payments"("onlineOrderId");
