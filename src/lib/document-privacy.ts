/** Skylight's customer-facing documents must never identify the selling storefront.
 * Both codes identify the client's custom setup (the registry uses skylight-factory-001). */
export function hidesDocumentStorefront(profiles: readonly string[] | null | undefined): boolean {
  return profiles?.some((code) => code === "skylight-custom-001" || code === "skylight-factory-001") ?? false;
}

/** Redact at the data boundary, so messages, HTML/PDF and public JSON share the same policy.
 * Customer contacts, delivery logistics, invoice references and amounts remain intact. */
export function redactDocumentStorefront<T extends object>(document: T, profiles: readonly string[] | null | undefined): T {
  if (!hidesDocumentStorefront(profiles)) return document;
  const result = { ...document } as Record<string, unknown>;
  for (const key of ["businessName", "branchName"]) if (key in result) result[key] = "";
  for (const key of ["physicalAddress", "primaryPhone", "businessAddress", "businessPhone", "receiptHeader", "receiptFooter", "invoiceHeader", "invoiceFooter", "quotationHeader", "quotationFooter", "businessKraPin", "kraPin", "logoDataUrl", "logoRatio"]) if (key in result) result[key] = null;
  if ("includeBusinessInfo" in result) result.includeBusinessInfo = false;
  return result as T;
}
