/**
 * Custom profiles: a client's own wording and behaviour, switched on per business from the admin
 * dashboard (Tenant.customProfiles holds the codes). Each profile is defined once, here, and this
 * file is copied by hand into SERVER and APP (src/lib), DESKTOP (src/shared/lib) and NEXT/admin
 * (src/lib): keep the copies identical. Nothing is hard-coded to a business: any tenant can be given
 * any profile, and a business without one sees the app exactly as before.
 */

export type CustomProfile = {
  code: string;
  /** What the admin dashboard lists it as. */
  label: string;
  description: string;
  /** Words shown differently on every screen, PDF, printout and message, as [usual, replacement] in
   * their usual capitalisation. Plurals, UPPER/lower case and "a"/"an" follow automatically. A
   * replacement must never contain its own usual word (the screens rewrite text repeatedly). */
  terms: Array<[string, string]>;
  /** The Main Store is listed on the Storefronts (locations) screen too, not only its own page. */
  mainStoreInLocations?: boolean;
  /** Invoices go through Customer Order Requests (SERVER services/order-request-service.ts): a request
   * waits for approval, approval creates the invoice and deducts stock, then the stock location
   * releases it with a delivery note, it's delivered, and it's completed. Without the "Order
   * Requests" approve permission nobody can create an invoice any other way. */
  orderApprovals?: boolean;
  /** Sales regions a customer is placed in (prices differ by region), e.g. Nairobi / Upcountry —
   * Customer.salesRegion; the field only shows for a business whose profile lists regions. */
  salesRegions?: string[];
  /** The delivery modes an order's Logistic Details offer as a dropdown (logistics.mode), e.g. Own
   * trolley / Logistics Company; [] or absent = free text. */
  deliveryModes?: string[];
  /** Expenses recorded by someone who can't approve them (Approvals → Approve) wait for approval and
   * count nowhere (totals, Close Till, Transactions) until approved — Expense.approvalStatus. */
  expenseApprovals?: boolean;
  /** Stock moves between locations only through Goods Received, which always records a receipt
   * (GRN): the Products screen's own Transfer (stock movements with no document) is gone. */
  receiptOnlyTransfers?: boolean;
  /** A delivery can go out with more than one rider: the main one (riderId) plus others
   * (delivery.otherRiderIds), picked when the order is dispatched. */
  multipleRiders?: boolean;
  /** Products can be marked as raw materials: bought and stocked (Purchases, receiving, the stock
   * ledger) but never sold — not in Checkout, invoices, quotations, order requests or the website —
   * and only seen by people who can see Purchases. Product.isRawMaterial. */
  rawMaterials?: boolean;
  /** Someone who can't approve orders (not a Super Admin, no Order Requests → Approve) only sees,
   * changes and uses the customers they created, and only sees the orders they placed (plus the
   * ones they fulfil). Customer.createdBy; lib/own-records.ts (SERVER). */
  ownRecordsOnly?: boolean;
  /** Every Super Admin gets a push for each Goods Received record: stock transferred between
   * locations (from → to) or received (SERVER stock-transfer-notification-service.ts). */
  stockMoveNotifications?: boolean;
  /** An invoice / approved order counts as a sale (revenue, net revenue, profit) on the day it's
   * made, paid or not — not as its money comes in. Money actually received, old balances included,
   * shows separately as Money In (SERVER mobile-metrics-service.ts computeSalesAndProfit). */
  salesOnApproval?: boolean;
  /** The dashboard shows only Total Revenue, Money In and Total Expenses — no Net Revenue, Net
   * Profit or Capital Invested (the client makes its own goods, so it has no buying prices). */
  simpleDashboard?: boolean;
  /** The printed delivery note is the client's own form: Customer Details, a No. / Product / Qty
   * table, Logistic Details (mode, vehicle, driver, delivery date, time), a confirmation line and
   * driver / customer signatures (SERVER document-html.ts buildFormDeliveryNoteHtml). */
  formDeliveryNote?: boolean;
  /** Customer Order Requests (and their invoices) never show the tax breakdown or the storefront's
   * details, and the order form doesn't offer either switch. */
  plainOrderDocuments?: boolean;
  /** A Customer Order Request can't be marked delivered or completed until a photo of the signed
   * delivery note is attached (SERVER lib/delivery-proofs.ts). */
  deliveryProof?: boolean;
  /** Every expense recorded by hand names its service provider (who was paid: "Kenya Bus Service",
   * "Uber", the shop the supplies came from), a free-text field the expense forms then require. */
  expenseServiceProvider?: boolean;
  /** Only a Super Admin records a payment on an existing invoice (Record Payment, Mark Paid, Collect
   * Payment, statement payments). Everyone else takes money only when placing an order paid before
   * delivery; an order completed on credit is paid later by a Super Admin. */
  superAdminPayments?: boolean;
  /** Stock is valued at selling price only: the business makes its own goods and keeps no buying
   * prices, so stock-at-cost and margin figures are hidden from the Inventory Report. */
  sellingValueOnly?: boolean;
  /** Working Hours: someone whose branch is the Main Store (it has no hours of its own) is locked
   * out whenever the storefronts are: when every storefront with working hours is locked. */
  mainStoreSharesHours?: boolean;
  /** Stock enters only through Goods Received, and a note recorded by anyone but a Super Admin waits
   * for a Super Admin to approve it before any stock moves (SERVER goods-receipt-request-service.ts).
   * Every other way of changing stock by hand (adjust stock, opening stock, Main Store receive and
   * distribute) is for Super Admins only. */
  receiptApprovals?: boolean;
  /** With a single storefront, the software calls it by its name ("Direct to OTC") instead of
   * "storefront" in Goods Received. */
  storefrontNameLabels?: boolean;
  /** A Customer Order Request is placed only with its delivery details: recipient, address, customer
   * phone and delivery mode (riders, vehicle and driver come at dispatch). */
  orderDeliveryRequired?: boolean;
  /** After Sales asks, after the customer, for an Individual Name and Individual Phone No. (whoever
   * brought the product in: the customer or someone sent; free text, optional). */
  afterSalesIndividual?: boolean;
  /** Riders are named only when the order is dispatched (by the storekeeper), never when it is placed;
   * dispatch needs one. */
  ridersAtDispatch?: boolean;
  /** An order's delivery cost (paid to the rider/courier) is entered at dispatch, not when the order is
   * placed, and becomes an expense waiting for approval; cancelling the order rejects it if still waiting. */
  deliveryCostAtDispatch?: boolean;
  /** Only a Super Admin exports files (Excel, CSV and PDF exports of lists and reports) and sees
   * customer statements at all; individual documents (invoices, delivery notes, …) stay open. */
  superAdminExports?: boolean;
  /** An order's notes (the invoice notes) are its "Payment Information": labelled so on the order form,
   * the order, its preview and the invoice it becomes (screens, printouts, shared link). */
  paymentInfoNotes?: boolean;
  /** Purchase movements (stock received from suppliers) show in the Stock Ledger to a Super Admin only. */
  superAdminPurchaseLedger?: boolean;
  /** A customer's credit limit is enforced: an order or invoice that would take what they owe on
   * unpaid invoices (plus orders waiting for approval) above their limit is refused. Customers without a
   * limit are unaffected; money paid up front uses no credit. */
  creditLimitEnforced?: boolean;
  /** A customer can carry default payment terms (cash before delivery, or 7 / 14 / 30 / 60 / 90 days),
   * set by whoever may assign salespeople; an order for them always uses those terms, nobody changes
   * them on the order. */
  customerPaymentTerms?: boolean;
  /** Every expense has optional "Borrowed before" / "Amount after" (salary advances: what the employee
   * already owed and what they will owe after this one), and whoever approves it can attach the payment
   * message (e.g. the M-Pesa confirmation). */
  expenseAdvanceFields?: boolean;
  /** Everyone but a Super Admin starts a shift before using the system (phone and PC) and ends it with a
   * summary: one shift a day, an earlier day's open shift must be ended first, and only a Super Admin
   * reopens an ended one. Super Admins are told when each shift starts and ends (SERVER shift-service.ts). */
  shiftTracking?: boolean;
  /** Stock leaves the Main Store for a storefront only through a stock request or Goods Received (each
   * with its own record): the Products screen's Transfer refuses the Main Store as the source and the
   * Main Store screen has no Distribute. Returning stock to the Main Store and transfers between other
   * locations stay as they are. */
  mainStoreOutViaRequests?: boolean;
  /** Built-in roles' defaults for a business with this profile, by role name, on top of the standard
   * ones: applied to its roles when the profile is switched on, and what "Restore defaults" restores. */
  roleDefaults?: Record<string, Record<string, string[]>>;
};

export type ProfileFeature = "mainStoreInLocations" | "orderApprovals" | "expenseApprovals" | "receiptOnlyTransfers" | "multipleRiders" | "rawMaterials" | "ownRecordsOnly" | "stockMoveNotifications" | "salesOnApproval" | "simpleDashboard" | "formDeliveryNote" | "plainOrderDocuments" | "deliveryProof" | "expenseServiceProvider" | "superAdminPayments" | "sellingValueOnly" | "mainStoreSharesHours" | "receiptApprovals" | "storefrontNameLabels" | "orderDeliveryRequired" | "afterSalesIndividual" | "ridersAtDispatch" | "deliveryCostAtDispatch" | "superAdminExports" | "paymentInfoNotes" | "superAdminPurchaseLedger" | "creditLimitEnforced" | "customerPaymentTerms" | "expenseAdvanceFields" | "shiftTracking" | "mainStoreOutViaRequests";

export const CUSTOM_PROFILES: readonly CustomProfile[] = [
  {
    code: "skylight-factory-001",
    label: "SKYLIGHT - FACTORY CUSTOM - 001",
    description:
      "Main Store is called Factory and listed with the storefronts; invoices are called Customer Order Requests and go through approval, release with a delivery note, delivery and completion.",
    terms: [
      ["Main Store", "Factory"],
      ["Invoice", "Customer Order Request"],
      ["Daily Expenses", "Expense Request"],
      ["Expenses", "Expense Request"],
    ],
    mainStoreInLocations: true,
    orderApprovals: true,
    salesRegions: ["Nairobi", "Upcountry", "Western", "MK", "Eastern"],
    deliveryModes: ["Own trolley", "Logistics Company", "Self Pick", "Others"],
    expenseApprovals: true,
    receiptOnlyTransfers: true,
    multipleRiders: true,
    rawMaterials: true,
    ownRecordsOnly: true,
    stockMoveNotifications: true,
    salesOnApproval: true,
    simpleDashboard: true,
    formDeliveryNote: true,
    plainOrderDocuments: true,
    deliveryProof: true,
    expenseServiceProvider: true,
    superAdminPayments: true,
    sellingValueOnly: true,
    mainStoreSharesHours: true,
    receiptApprovals: true,
    storefrontNameLabels: true,
    orderDeliveryRequired: true,
    afterSalesIndividual: true,
    ridersAtDispatch: true,
    deliveryCostAtDispatch: true,
    superAdminExports: true,
    paymentInfoNotes: true,
    superAdminPurchaseLedger: true,
    creditLimitEnforced: true,
    customerPaymentTerms: true,
    expenseAdvanceFields: true,
    // Everyone raises expenses for approval (each non-approver sees only their own), so every
    // built-in role has Expenses; Manager already has all of it.
    roleDefaults: {
      // No Purchases (nor requisitions, which also open it) or Suppliers; customers to look up only.
      Storekeeper: {
        // They dispatch and deliver orders (Order Fulfilment), and handle stock only physically:
        // products, categories and stock are look-only in the system.
        order_fulfilment: ["view", "edit"],
        products: ["view"],
        categories: ["view"],
        inventory: ["view"],
        main_store: ["view"],
        stock_transfers: ["view"],
        stock_requests: ["view"],
        purchases: [],
        purchase_requisitions: [],
        local_credit_purchases: [],
        suppliers: [],
        international_suppliers: [],
        customers: ["view"],
        expenses: ["view", "create", "edit"],
        // They attach the delivery (riders included) when an order is dispatched.
        riders: ["view", "create", "edit", "delete"],
      },
      // No Purchases either (nor requisitions or local credit purchases, which also open it).
      Cashier: {
        // The last two steps of their own orders: mark delivered and complete (not approve).
        order_requests: ["view", "create", "edit", "complete"],
        order_fulfilment: ["deliver"],
        purchases: [],
        purchase_requisitions: [],
        local_credit_purchases: [],
        expenses: ["view", "create", "edit"],
        // Edit customers too, including Adjust Balance (a balance brought forward).
        customers: ["view", "create", "edit"],
      },
    },
  },
  {
    code: "shifts-001",
    label: "SHIFTS - START / END SHIFT - 001",
    description:
      "Employees (not Super Admins) start a shift before they can use the system and end it with a summary, once a day; Super Admins are notified when each shift starts and ends.",
    terms: [],
    shiftTracking: true,
  },
  {
    code: "main-store-requests-001",
    label: "MAIN STORE OUT - STOCK REQUESTS ONLY - 001",
    description:
      "Stock goes from the Main Store to a storefront only through a stock request or Goods Received: no Products-screen Transfer out of the Main Store and no Main Store Distribute. Returns to the Main Store and other transfers stay.",
    terms: [],
    mainStoreOutViaRequests: true,
  },
];

export function isCustomProfileCode(code: string): boolean {
  return CUSTOM_PROFILES.some((profile) => profile.code === code);
}

/** The business's profiles, skipping codes this copy doesn't know (an app older than the profile). */
export function activeProfiles(codes: readonly string[] | null | undefined): CustomProfile[] {
  if (!codes || codes.length === 0) return [];
  return CUSTOM_PROFILES.filter((profile) => codes.includes(profile.code));
}

export function hasProfileFeature(
  codes: readonly string[] | null | undefined,
  feature: ProfileFeature,
): boolean {
  return activeProfiles(codes).some((profile) => profile[feature] === true);
}

/** The sales regions a business's profiles list ([] = no region field). */
export function profileSalesRegions(codes: readonly string[] | null | undefined): string[] {
  return [...new Set(activeProfiles(codes).flatMap((profile) => profile.salesRegions ?? []))];
}

/** The delivery modes a business's profiles list ([] = typed freely). */
export function profileDeliveryModes(codes: readonly string[] | null | undefined): string[] {
  return [...new Set(activeProfiles(codes).flatMap((profile) => profile.deliveryModes ?? []))];
}

/** The business's profiles' defaults for one built-in role ({} when none). */
export function profileRoleDefaults(codes: readonly string[] | null | undefined, roleName: string): Record<string, string[]> {
  const wanted = roleName.trim().toLowerCase();
  const merged: Record<string, string[]> = {};
  for (const profile of activeProfiles(codes)) {
    for (const [name, permissions] of Object.entries(profile.roleDefaults ?? {})) {
      if (name.toLowerCase() === wanted) Object.assign(merged, permissions);
    }
  }
  return merged;
}

export type Relabeler = (text: string) => string;

export const NO_RELABEL: Relabeler = (text) => text;

function pluralOf(word: string): string {
  return /[^aeiou]y$/i.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** "Main Store" pattern that also matches "main  store" across a line break. */
function wordsPattern(words: string): string {
  return words.split(/\s+/).map(escapeRegExp).join("\\s+");
}

function matchCase(found: string, replacement: string): string {
  const letters = found.replace(/[^A-Za-z]/g, "");
  if (letters.length > 1 && letters === letters.toUpperCase()) return replacement.toUpperCase();
  if (found[0] === found[0]?.toLowerCase()) return replacement.toLowerCase();
  return replacement;
}

/**
 * One function rewriting every term of the business's profiles in a piece of text: "Invoices" →
 * "Customer Order Requests", "an invoice" → "a customer order request", "MAIN STORE" → "FACTORY".
 * Whole words only ("INV-0001" and "invoiced" stay). NO_RELABEL when the business has no terms.
 * Avoids lookbehind, which older iPhone Safari can't compile.
 */
export function relabeler(codes: readonly string[] | null | undefined): Relabeler {
  const terms = activeProfiles(codes).flatMap((profile) => profile.terms);
  if (terms.length === 0) return NO_RELABEL;
  const rules = terms.map(([usual, replacement]) => ({
    pattern: new RegExp(
      `(^|[^\\w-])(?:(an?)(\\s+))?(${wordsPattern(pluralOf(usual))}|${wordsPattern(usual)})(?![\\w-])`,
      "gi",
    ),
    plural: pluralOf(usual).toLowerCase(),
    replacement,
  }));
  return (text) => {
    if (!text) return text;
    let result = text;
    for (const rule of rules) {
      result = result.replace(
        rule.pattern,
        (_match, before: string, article: string | undefined, space: string | undefined, found: string) => {
          const isPlural = found.replace(/\s+/g, " ").toLowerCase() === rule.plural;
          const word = matchCase(found, isPlural ? pluralOf(rule.replacement) : rule.replacement);
          if (!article) return `${before}${word}`;
          const fitting = /^[aeiou]/i.test(word) ? "an" : "a";
          // "AN INVOICE" → "A CUSTOMER…", "An invoice" → "A customer…", "an invoice" → "a customer…".
          const cased =
            word === word.toUpperCase()
              ? fitting.toUpperCase()
              : /^[A-Z]/.test(article)
                ? `${fitting[0]!.toUpperCase()}${fitting.slice(1)}`
                : fitting;
          return `${before}${cased}${space ?? " "}${word}`;
        },
      );
    }
    return result;
  };
}

/** The software's own wording, generated from the source by scripts/relabel-phrases.mjs: exact
 * phrases, and templates whose pieces sit around a value (`Invoice ${number}` → ["Invoice ", ""]). */
export type SoftwarePhrases = { exact: readonly string[]; templates: readonly (readonly string[])[] };

function keepOuterSpace(original: string, replaced: string): string {
  return `${/^\s*/.exec(original)![0]}${replaced}${/\s*$/.exec(original)![0]}`;
}

/**
 * Renames ONLY the software's own wording, never data: text is rewritten only when it is one of the
 * software's phrases, and inside a template only the software's pieces change while the value
 * (a customer, product or location name, a number) stays exactly as stored. A name a business typed,
 * like "Main Store Ltd", is never a software phrase and is never touched. A message of several lines
 * is matched line by line. NO_RELABEL for a business without terms.
 */
export function softwareRelabeler(codes: readonly string[] | null | undefined, phrases: SoftwarePhrases): Relabeler {
  const relabel = relabeler(codes);
  if (relabel === NO_RELABEL) return NO_RELABEL;
  const exact = new Set(phrases.exact);
  const termWords = new Set(
    activeProfiles(codes)
      .flatMap((profile) => profile.terms.flatMap(([usual]) => [usual, pluralOf(usual)]))
      .flatMap((term) => term.toLowerCase().split(/\s+/))
      .concat(["a", "an", "the"]),
  );
  const templates = phrases.templates.map((pieces) => ({
    pieces,
    pattern: new RegExp(`^${pieces.map((piece) => escapeRegExp(piece).replace(/ /g, "\\s+")).join("([\\s\\S]*?)")}$`),
    // `Invoice ${number}` has no wording of its own beyond the term, so "Invoice book" (a product)
    // would fit it too: such a template only matches a number or code ("INV-D2-0001", "12").
    valuesOnly: (pieces.join(" ").toLowerCase().match(/[a-z]+/g) ?? []).every((word) => termWords.has(word)),
  }));
  const isValue = (text: string): boolean => /\d/.test(text) && !/[a-z]/.test(text);

  function phrase(text: string): string | null {
    const core = text.replace(/\s+/g, " ").trim();
    if (!core) return null;
    if (exact.has(core)) return keepOuterSpace(text, relabel(core));
    for (const { pieces, pattern, valuesOnly } of templates) {
      const match = pattern.exec(core);
      if (!match || (valuesOnly && !match.slice(1).every((value) => isValue(value ?? "")))) continue;
      let result = relabel(pieces[0] ?? "");
      for (let i = 1; i < pieces.length; i += 1) result += `${match[i] ?? ""}${relabel(pieces[i] ?? "")}`;
      return keepOuterSpace(text, result);
    }
    return null;
  }

  return (text) => {
    if (!text || relabel(text) === text) return text;
    const whole = phrase(text);
    if (whole !== null) return whole;
    if (!text.includes("\n")) return text;
    return text
      .split("\n")
      .map((line) => phrase(line) ?? line)
      .join("\n");
  };
}

/** Relabels the text of an HTML document (PDFs, printouts), never its tags, styles or scripts. */
export function relabelHtml(html: string, relabel: Relabeler): string {
  if (relabel === NO_RELABEL) return html;
  let insideOf: string | null = null;
  // An element marked data-no-relabel keeps its text exactly (e.g. a document's own title), like the
  // screens' relabel-dom: [its tag name, how many of that tag are open inside it].
  let kept: [string, number] | null = null;
  return html.replace(/(<[^>]*>)|([^<]+)/g, (_part, tag: string | undefined, text: string | undefined) => {
    if (tag !== undefined) {
      const name = /^<\s*(\/?)\s*([a-zA-Z]+)/.exec(tag);
      if (name) {
        const tagName = name[2]!.toLowerCase();
        const closing = Boolean(name[1]);
        if (!closing && (tagName === "style" || tagName === "script")) insideOf = tagName;
        else if (closing && tagName === insideOf) insideOf = null;
        if (kept && tagName === kept[0] && !/\/\s*>$/.test(tag)) {
          kept = closing ? (kept[1] === 1 ? null : [kept[0], kept[1] - 1]) : [kept[0], kept[1] + 1];
        } else if (!kept && !closing && /\sdata-no-relabel\b/.test(tag) && !/\/\s*>$/.test(tag)) {
          kept = [tagName, 1];
        }
      }
      return tag;
    }
    return insideOf || kept ? text ?? "" : relabel(text ?? "");
  });
}

/** What an invoice's notes are called: "Payment Information" with custom profile feature "paymentInfoNotes". */
export function invoiceNotesLabel(codes: readonly string[] | null | undefined): string {
  return hasProfileFeature(codes, "paymentInfoNotes") ? "Payment Information" : "Notes";
}

/** Custom profile feature "customerPaymentTerms": the choices for a customer's default terms (0 = cash
 * before delivery, otherwise days to pay). */
export const CUSTOMER_PAYMENT_TERMS: readonly number[] = [0, 7, 14, 21, 30, 60, 90];

/** "Cash before delivery" / "7 days". */
export function customerPaymentTermsLabel(days: number): string {
  return days === 0 ? "Cash before delivery" : `${days} days`;
}
