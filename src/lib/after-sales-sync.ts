function canonical(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    return item;
  });
}
/** A mutable repair must never silently overwrite another device's work. Exact replays are safe. */
export function afterSalesSyncConflict(
  current:
    ({ localUpdatedAt: Date; status: string } & Record<string, unknown>) | null,
  incoming: Record<string, unknown>,
): boolean {
  if (!current) return false;
  const fields = [
    "id",
    "serviceNumber",
    "customerId",
    "customerName",
    "customerPhone",
    "individualName",
    "individualPhone",
    "productId",
    "productName",
    "productSku",
    "dateReceived",
    "purchaseReceiptDate",
    "warrantyStatus",
    "productIssue",
    "howToRepair",
    "costCoveredBy",
    "dateRepaired",
    "returnToCustomerDate",
    "remarks",
    "status",
    "history",
  ];
  const exactContent = fields.every(
    (key) =>
      current[key] === undefined ||
      // An older desktop sends no individual fields: they stay as stored.
      (incoming[key] === undefined && key.startsWith("individual")) ||
      canonical(current[key]) === canonical(incoming[key]),
  );
  if (
    typeof incoming.localUpdatedAt === "string" &&
    Date.parse(incoming.localUpdatedAt) === current.localUpdatedAt.getTime() &&
    exactContent
  )
    return false;
  const order = ["received", "repairing", "repaired", "returned", "completed"];
  return (
    typeof incoming.baseUpdatedAt !== "string" ||
    Date.parse(incoming.baseUpdatedAt) !== current.localUpdatedAt.getTime() ||
    order.indexOf(String(incoming.status)) < order.indexOf(current.status)
  );
}
