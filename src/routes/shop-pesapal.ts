import { Router } from "express";
import { handleStoreIpn } from "../services/online-pesapal-service.js";

/**
 * Pesapal's IPN for STORES' own accounts (website orders paid by card / Airtel Money). Every store
 * account registers this same URL (online-pesapal-service.ts storeIpnUrl); the notification is matched
 * by its OrderTrackingId and always followed by a live GetTransactionStatus on that store's account —
 * the IPN itself proves nothing. Blue Ledger's own billing IPN is /billing-pesapal/ipn.
 */
export const shopPesapalRouter = Router();

shopPesapalRouter.get("/ipn", async (req, res) => {
  const orderTrackingId = typeof req.query.OrderTrackingId === "string" ? req.query.OrderTrackingId : undefined;
  const orderMerchantReference = typeof req.query.OrderMerchantReference === "string" ? req.query.OrderMerchantReference : undefined;
  const orderNotificationType = typeof req.query.OrderNotificationType === "string" ? req.query.OrderNotificationType : "IPNCHANGE";

  await handleStoreIpn(orderTrackingId).catch((err) => console.error("[shop-pesapal] IPN failed:", err));

  // Pesapal requires this exact acknowledgment shape back, whatever happened internally.
  res.json({ orderNotificationType, orderTrackingId, orderMerchantReference, status: 200 });
});
