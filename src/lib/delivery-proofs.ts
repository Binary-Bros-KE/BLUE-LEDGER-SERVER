import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { HttpError } from "./http-error.js";

/**
 * Photos of signed delivery notes (custom profile feature "deliveryProof"), kept on the server's own
 * disk rather than a public bucket: they show customers' names, addresses and signatures, so they are
 * only ever served through an authenticated route. The folder is git-ignored, so deploys
 * (`git reset --hard`) leave it alone. Laid out `<tenantId>/<orderRequestId>/<proofId>.jpg`.
 *
 * Every upload is re-encoded (turned upright, at most 2000px, JPEG quality 78, metadata such as GPS
 * dropped): a phone photo arrives at a few MB and is stored at a few hundred KB.
 */

const ROOT = path.resolve(process.env.DELIVERY_PROOFS_DIR?.trim() || path.join(process.cwd(), "storage", "delivery-proofs"));
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

function fileOf(tenantId: string, orderRequestId: string, proofId: string): string {
  if (![tenantId, orderRequestId, proofId].every((part) => SAFE_ID.test(part))) throw new HttpError(400, "Invalid photo reference");
  return path.join(ROOT, tenantId, orderRequestId, `${proofId}.jpg`);
}

/** Decodes a data URL (or bare base64) photo, re-encodes it and stores it. Returns its id. */
export async function storeDeliveryProof(tenantId: string, orderRequestId: string, image: string): Promise<{ proofId: string; sizeBytes: number }> {
  const base64 = image.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
  const raw = Buffer.from(base64, "base64");
  if (raw.byteLength === 0) throw new HttpError(400, "The photo is empty");
  if (raw.byteLength > MAX_UPLOAD_BYTES) throw new HttpError(413, "The photo is too large (8 MB at most)");
  let jpeg: Buffer;
  try {
    jpeg = await sharp(raw).rotate().resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 78, mozjpeg: true }).toBuffer();
  } catch {
    throw new HttpError(400, "That file isn't a photo we can read");
  }
  const proofId = randomUUID().replace(/-/g, "");
  const file = fileOf(tenantId, orderRequestId, proofId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, jpeg);
  return { proofId, sizeBytes: jpeg.byteLength };
}

export async function readDeliveryProof(tenantId: string, orderRequestId: string, proofId: string): Promise<Buffer> {
  try {
    return await readFile(fileOf(tenantId, orderRequestId, proofId));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(404, "Photo not found");
  }
}

export async function deleteDeliveryProof(tenantId: string, orderRequestId: string, proofId: string): Promise<void> {
  await unlink(fileOf(tenantId, orderRequestId, proofId)).catch(() => undefined);
}
