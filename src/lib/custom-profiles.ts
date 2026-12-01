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
};

export const CUSTOM_PROFILES: readonly CustomProfile[] = [
  {
    code: "skylight-factory-001",
    label: "SKYLIGHT - FACTORY CUSTOM - 001",
    description:
      "Main Store is called Factory and listed with the storefronts; invoices are called Customer Order Requests.",
    terms: [
      ["Main Store", "Factory"],
      ["Invoice", "Customer Order Request"],
    ],
    mainStoreInLocations: true,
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
  feature: "mainStoreInLocations",
): boolean {
  return activeProfiles(codes).some((profile) => profile[feature] === true);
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

/** Relabels the text of an HTML document (PDFs, printouts), never its tags, styles or scripts. */
export function relabelHtml(html: string, relabel: Relabeler): string {
  if (relabel === NO_RELABEL) return html;
  let insideOf: string | null = null;
  return html.replace(/(<[^>]*>)|([^<]+)/g, (_part, tag: string | undefined, text: string | undefined) => {
    if (tag !== undefined) {
      const name = /^<\s*(\/?)\s*([a-zA-Z]+)/.exec(tag);
      if (name) {
        const tagName = name[2]!.toLowerCase();
        if (!name[1] && (tagName === "style" || tagName === "script")) insideOf = tagName;
        else if (name[1] && tagName === insideOf) insideOf = null;
      }
      return tag;
    }
    return insideOf ? text ?? "" : relabel(text ?? "");
  });
}
