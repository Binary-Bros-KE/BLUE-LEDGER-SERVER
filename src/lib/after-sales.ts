export const AFTER_SALES_STAGES = [
  "received",
  "repairing",
  "repaired",
  "returned",
  "completed",
] as const;
export type AfterSalesStatus = (typeof AFTER_SALES_STAGES)[number];
export type AfterSalesInput = {
  dateReceived: string;
  customerId: string;
  individualName?: string;
  individualPhone?: string;
  purchaseReceiptDate: string;
  warrantyStatus: "valid" | "expired";
  productId: string;
  productIssue: string;
  howToRepair: string;
  costCoveredBy: "customer" | "company";
  dateRepaired: string | null;
  returnToCustomerDate: string | null;
  remarks: string;
};
export type AfterSalesEvent = {
  at: string;
  by: string;
  byName: string;
  status: AfterSalesStatus;
  action: "created" | "edited" | "status";
};
export type AfterSalesCase = AfterSalesInput & {
  id: string;
  serviceNumber: string;
  customerName: string;
  customerPhone: string;
  productName: string;
  productSku: string;
  status: AfterSalesStatus;
  history: AfterSalesEvent[];
  createdAt: string;
  updatedAt: string;
  syncStatus?: string;
};
export type AfterSalesLookups = {
  customers: { id: string; name: string; phone: string }[];
  products: { id: string; name: string; sku: string }[];
};
export function assertAfterSalesTransition(
  from: AfterSalesStatus,
  to: AfterSalesStatus,
): void {
  if (AFTER_SALES_STAGES.indexOf(to) !== AFTER_SALES_STAGES.indexOf(from) + 1)
    throw new Error(
      "Move this repair to the next stage only. Refresh if another user has updated it.",
    );
}
