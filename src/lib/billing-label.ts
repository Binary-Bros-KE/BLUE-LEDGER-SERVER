/** What a business pays on, in place of the retired plan name (heartbeat planName, Activity tab). */
export function billingLabel(subscription: { billingCycle: string } | null | undefined): string {
  if (!subscription) return "";
  if (subscription.billingCycle === "MONTHLY") return "Monthly";
  if (subscription.billingCycle === "YEARLY") return "Yearly";
  return "One-time";
}
