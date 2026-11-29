import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Payment credentials at rest (M-Pesa till consumer key/secret/passkey, Pesapal consumer secret) are
 * stored sealed: AES-256-GCM, written as "enc:v1:<iv>:<tag>:<ciphertext>" (base64). A database dump
 * alone no longer gives anyone a shop's till or Pesapal account.
 *
 * The key comes from CREDENTIALS_KEY when set, else from JWT_SECRET. Whichever is in use must never be
 * changed without first re-saving every till / Pesapal account — sealed values can't be opened with a
 * different key (open() then throws, and that payment method stops working until it's re-entered).
 *
 * Plain values (rows saved before sealing existed) are read as-is and sealed by
 * sealStoredCredentials() at boot, so the switch-over needs no manual step.
 */

const PREFIX = "enc:v1:";

// Read straight from the process environment (env.ts validates both at boot) so this stays a pure,
// testable module.
function key(): Buffer {
  const material = process.env.CREDENTIALS_KEY || process.env.JWT_SECRET;
  if (!material) throw new Error("CREDENTIALS_KEY or JWT_SECRET must be set to read payment credentials");
  return createHash("sha256").update(`blue-ledger-credentials:${material}`).digest();
}

export function isSealed(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(PREFIX);
}

/** Seals a credential for storage. Empty and already-sealed values pass through unchanged. */
export function seal(plain: string): string {
  if (!plain || isSealed(plain)) return plain;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `${PREFIX}${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${data.toString("base64")}`;
}

/** Opens a stored credential. A plain (not yet sealed) value is returned as it is. */
export function open(stored: string): string {
  if (!isSealed(stored)) return stored;
  const [iv, tag, data] = stored.slice(PREFIX.length).split(":");
  if (!iv || !tag || !data) throw new Error("A stored payment credential is damaged — re-enter it in settings.");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("A stored payment credential can't be read (was CREDENTIALS_KEY / JWT_SECRET changed?) — re-enter it in settings.");
  }
}

/** The secret fields of an M-Pesa till row (MpesaTillSettings / OutletMpesaSettings). */
export const TILL_SECRET_FIELDS = ["consumerKey", "consumerSecret", "passkey"] as const;

type TillSecrets = { consumerKey: string; consumerSecret: string; passkey: string };

/** A till row with its secrets opened — what the M-Pesa client needs. */
export function openTill<T extends TillSecrets>(row: T): T {
  return { ...row, consumerKey: open(row.consumerKey), consumerSecret: open(row.consumerSecret), passkey: open(row.passkey) };
}

/** Till secrets sealed for writing. */
export function sealTill<T extends Partial<TillSecrets>>(data: T): T {
  return {
    ...data,
    ...(data.consumerKey !== undefined ? { consumerKey: seal(data.consumerKey) } : {}),
    ...(data.consumerSecret !== undefined ? { consumerSecret: seal(data.consumerSecret) } : {}),
    ...(data.passkey !== undefined ? { passkey: seal(data.passkey) } : {}),
  };
}
