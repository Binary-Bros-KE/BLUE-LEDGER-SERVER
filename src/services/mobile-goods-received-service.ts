import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { assertNotDropshipLinked } from "../lib/dropship-links.js";
import { HttpError, NotFoundError } from "../lib/http-error.js";
import { adjustEarmark } from "../lib/invoice-stock.js";
import { ensureEmployeeMobileSequence, mintMobileDocumentNumber } from "../lib/mobile-numbering.js";
import { withTenantContext } from "../lib/tenant-context.js";
import { hasProfileFeature } from "../lib/custom-profiles.js";
import { prisma } from "../prisma.js";
import { notifyStockReceipts } from "./stock-transfer-notification-service.js";
import type { MobileSession } from "../middleware/mobile-auth.js";
import { OWNER_APP_DEVICE_ID } from "./mobile-checkout-service.js";
import { assertCanDecrease, loadActorScope, writeStockMovement } from "./mobile-products-service.js";

/**
 * Goods Received on the Owner App — DESKTOP's stock-receipt-service.ts createStockReceipt, server-side:
 * many products received in one batch with a permanent GRN record. Same five destinations:
 *  - main_store: into the Main Store, always unallocated (main_store.edit);
 *  - storefront: straight to a storefront;
 *  - main_store_transfer: from the Main Store to a storefront — its own earmark first, then the
 *    unallocated pool (stock_transfers.create; DESKTOP's distributeMainStoreStockCore);
 *  - location_transfer: between two storefronts (stock_transfers.create);
 *  - main_store_return: a storefront's stock back into the Main Store's UNALLOCATED pool.
 * The phone can't fulfil a stock request (DESKTOP-only).
 *
 * Writes exactly what DESKTOP's own push produces: a `stock_receipts` row (items JSON with the
 * before/after quantities frozen at the moment of receiving) and `stock_movements` referencing it
 * (referenceType "stock_receipt") — DESKTOP's Goods Received list derives "transfer from …" from those
 * movements, so a phone receipt lists there exactly like a desktop one. Main Store earmarks change
 * through their own synced rows (adjustEarmark), never by replaying movements. Numbers are
 * "GRN-M{n}-000001" (the employee's mobile tag), never colliding with a desktop's "GRN-D{n}-…".
 *
 * Branch-scoped employees (non-Super-Admin with a branch) receive only at their own storefront, like
 * DESKTOP — and, like the phone's Transfer Stock, only ever SEND from their own storefront: a
 * storefront-to-storefront move can't take another branch's stock.
 */

export const DESTINATIONS = ["main_store", "storefront", "main_store_transfer", "location_transfer", "main_store_return"] as const;
type Destination = (typeof DESTINATIONS)[number];

const targetSchema = z.object({
  destination: z.enum(DESTINATIONS),
  /** The receiving storefront (storefront / main_store_transfer / location_transfer). */
  locationId: z.string().trim().min(1).nullish(),
  /** The sending storefront (location_transfer / main_store_return). */
  fromLocationId: z.string().trim().min(1).nullish(),
  /** Legacy input accepted for older clients; new Main Store receipts are always unallocated. */
  allocationStorefrontId: z.string().trim().min(1).nullish(),
});

const createSchema = targetSchema.extend({
  /** Client-minted, once per form — a retry returns the receipt already recorded. */
  id: z.string().trim().min(8).max(80),
  notes: z.string().trim().max(500).nullish(),
  items: z
    .array(z.object({ productId: z.string().trim().min(1), quantity: z.number().int().positive().max(10_000_000) }))
    .min(1, "Add at least one product")
    .max(300),
});

const previewSchema = targetSchema.extend({ productIds: z.array(z.string().trim().min(1)).max(300) });

const listQuerySchema = z.object({
  search: z.string().trim().max(60).optional(),
  page: z.coerce.number().int().min(1).default(1),
});

const PAGE_SIZE = 30;
const MAIN_STORE_TYPE = "distribution_center";
const NON_STOREFRONT_TYPES = new Set(["distribution_center", "warehouse"]);

type ReceiptItem = {
  id: string;
  productId: string;
  quantityReceived: number;
  previousQuantity: number;
  newQuantity: number;
  mainStorePreviousQuantity: number | null;
  mainStoreNewQuantity: number | null;
  createdAt: string;
};

export type MobileGoodsReceivedListItem = {
  id: string;
  receiptNumber: string;
  locationName: string;
  allocationStorefrontName: string | null;
  /** purchase = new stock; transfer = from the Main Store; location_transfer = from a storefront. */
  sourceType: "purchase" | "transfer" | "location_transfer";
  transferFromLocationName: string | null;
  receivedByName: string;
  itemCount: number;
  totalQuantityReceived: number;
  notes: string | null;
  createdAt: string;
};

export type MobileGoodsReceived = MobileGoodsReceivedListItem & {
  items: Array<Omit<ReceiptItem, "id" | "createdAt"> & { productName: string; sku: string }>;
};

function can(session: MobileSession, module: string, action: string): boolean {
  return Boolean(session.isSuperAdmin || session.permissions?.[module]?.includes(action));
}

function requireGrant(session: MobileSession, module: string, action: string): void {
  if (!can(session, module, action)) {
    throw new HttpError(403, `Your account doesn't have "${action}" access to ${module} — ask your Super Admin to grant it.`);
  }
}

type Resolved = {
  destination: Destination;
  /** Where the stock lands (the receipt's locationId). */
  targetId: string;
  allocationStorefrontId: string | null;
  /** The sending side, when there is one (Main Store for main_store_transfer). */
  fromId: string | null;
};

/** DESKTOP's destination checks + this app's branch-scope rule; throws a plain message on anything off. */
async function resolveTarget(tx: Prisma.TransactionClient, session: MobileSession, branchScope: string | null, input: z.infer<typeof targetSchema>): Promise<Resolved> {
  const { tenantId } = session;
  const locations = await tx.location.findMany({ where: { tenantId }, select: { id: true, locationName: true, locationType: true, status: true } });
  const byId = new Map(locations.map((l) => [l.id, l]));
  const mainStore = locations.find((l) => l.locationType === MAIN_STORE_TYPE) ?? null;
  const requireMainStore = () => {
    if (!mainStore) throw new HttpError(400, "No Main Store is set up for this business yet");
    return mainStore.id;
  };
  const storefront = (id: string | null | undefined, missing: string, label: string) => {
    if (!id) throw new HttpError(400, missing);
    const location = byId.get(id);
    if (!location || NON_STOREFRONT_TYPES.has(location.locationType)) throw new NotFoundError(`${label} not found`);
    if (location.status !== "active") throw new HttpError(400, `"${location.locationName}" is not active`);
    return location.id;
  };

  switch (input.destination) {
    case "main_store": {
      requireGrant(session, "main_store", "edit");

      return { destination: "main_store", targetId: requireMainStore(), allocationStorefrontId: null, fromId: null };
    }
    case "storefront":
      return {
        destination: "storefront",
        targetId: storefront(branchScope ?? input.locationId, "Choose which storefront this receipt is for", "Storefront"),
        allocationStorefrontId: null,
        fromId: null,
      };
    case "main_store_transfer":
      requireGrant(session, "stock_transfers", "create");
      return {
        destination: "main_store_transfer",
        targetId: storefront(branchScope ?? input.locationId, "Choose which storefront this receipt is for", "Storefront"),
        allocationStorefrontId: null,
        fromId: requireMainStore(),
      };
    case "location_transfer": {
      requireGrant(session, "stock_transfers", "create");
      const fromId = storefront(input.fromLocationId, "Choose which storefront this stock is coming from", "Source storefront");
      if (branchScope && fromId !== branchScope) throw new HttpError(403, "You can only send stock from your own storefront");
      const targetId = storefront(input.locationId, "Choose which storefront this receipt is for", "Storefront");
      if (fromId === targetId) throw new HttpError(400, "Choose two different locations");
      return { destination: "location_transfer", targetId, allocationStorefrontId: null, fromId };
    }
    case "main_store_return": {
      requireGrant(session, "stock_transfers", "create");
      const fromId = storefront(input.fromLocationId, "Choose which storefront this stock is coming from", "Source storefront");
      if (branchScope && fromId !== branchScope) throw new HttpError(403, "You can only send stock from your own storefront");
      return { destination: "main_store_return", targetId: requireMainStore(), allocationStorefrontId: null, fromId };
    }
  }
}

/** Per product: what the receiving side holds now (the bucket for main_store, matching the receipt's
 * own "previous quantity") and what the sending side can give (null without one). Main Store
 * "available" for a storefront = its own earmark + the unallocated pool (DESKTOP's draw order). */
async function stockFigures(tx: Prisma.TransactionClient, tenantId: string, r: Resolved, productIds: string[]) {
  const locationIds = [r.targetId, ...(r.fromId ? [r.fromId] : [])];
  const [balances, allocations] = await Promise.all([
    tx.inventory.findMany({ where: { tenantId, productId: { in: productIds }, locationId: { in: locationIds } }, select: { productId: true, locationId: true, quantity: true } }),
    tx.mainStoreAllocation.findMany({ where: { tenantId, productId: { in: productIds }, storefrontId: { not: null } }, select: { productId: true, storefrontId: true, quantity: true } }),
  ]);
  const balance = (productId: string, locationId: string) => balances.find((b) => b.productId === productId && b.locationId === locationId)?.quantity ?? 0;
  const named = (productId: string) => allocations.filter((a) => a.productId === productId);
  const earmark = (productId: string, storefrontId: string) => Math.max(0, named(productId).find((a) => a.storefrontId === storefrontId)?.quantity ?? 0);
  // Unallocated is always derived (total minus every named earmark), never stored — DESKTOP's rule.
  const unallocated = (productId: string, mainStoreId: string) =>
    Math.max(0, balance(productId, mainStoreId) - named(productId).reduce((sum, a) => sum + a.quantity, 0));

  return new Map(
    productIds.map((productId) => {
      const current =
        r.destination === "main_store"
          ? r.allocationStorefrontId
            ? earmark(productId, r.allocationStorefrontId)
            : unallocated(productId, r.targetId)
          : balance(productId, r.targetId);
      const available =
        r.destination === "main_store_transfer"
          ? earmark(productId, r.targetId) + unallocated(productId, r.fromId!)
          : r.fromId
            ? balance(productId, r.fromId)
            : null;
      return [
        productId,
        {
          current,
          available,
          earmarked: r.destination === "main_store_transfer" ? earmark(productId, r.targetId) : 0,
          targetOnHand: balance(productId, r.targetId),
          fromOnHand: r.fromId ? balance(productId, r.fromId) : null,
        },
      ];
    }),
  );
}

export type MobileGoodsReceivedPreview = { items: Array<{ productId: string; current: number; available: number | null }> };

/** The form's live "Now → After" and "Available" figures for the chosen destination. */
export async function previewGoodsReceived(session: MobileSession, input: unknown): Promise<MobileGoodsReceivedPreview> {
  const parsed = previewSchema.parse(input);
  return withTenantContext(session.tenantId, async (tx) => {
    const actor = await loadActorScope(tx, session);
    const resolved = await resolveTarget(tx, session, actor.branchScope, parsed);
    const productIds = [...new Set(parsed.productIds)];
    if (productIds.length === 0) return { items: [] };
    const figures = await stockFigures(tx, session.tenantId, resolved, productIds);
    return { items: productIds.map((productId) => ({ productId, current: figures.get(productId)!.current, available: figures.get(productId)!.available })) };
  });
}

export type GoodsReceivedInput = z.infer<typeof createSchema>;
export const goodsReceivedInputSchema = createSchema;

export async function createGoodsReceived(session: MobileSession, input: unknown): Promise<MobileGoodsReceived> {
  const parsed = createSchema.parse(input);
  const { tenantId } = session;
  // Custom profile feature "receiptApprovals": only a Super Admin records one straight away; anyone
  // else sends it for approval (goods-receipt-request-service.ts).
  if (!session.isSuperAdmin && (await receiptApprovalsOn(tenantId))) {
    throw new HttpError(403, "Goods Received notes here wait for a Super Admin's approval. Send it for approval instead.");
  }

  let receiptId = "";
  let created = false;
  await withTenantContext(tenantId, async (tx) => {
    const actor = await loadActorScope(tx, session);
    ({ receiptId, created } = await recordGoodsReceivedInTx(tx, session, actor, parsed));
  });

  // Super Admins hear about it (custom profile feature "stockMoveNotifications").
  if (created) notifyStockReceipts(tenantId, [receiptId]);
  return getGoodsReceived(session, receiptId);
}

/** Whether this business sends Goods Received notes for approval (custom profile "receiptApprovals"). */
export async function receiptApprovalsOn(tenantId: string): Promise<boolean> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { customProfiles: true } });
  return hasProfileFeature(tenant?.customProfiles, "receiptApprovals");
}

/** Checks the target and products without writing anything: what a note sent for approval must pass.
 * The destination grants (Main Store edit, stock transfers) are the approver's, so only the branch
 * rule applies here. Returns the concrete locations, so approval records exactly what was asked. */
export async function validateGoodsReceivedInTx(tx: Prisma.TransactionClient, session: MobileSession, branchScope: string | null, parsed: GoodsReceivedInput) {
  const r = await resolveTarget(tx, { ...session, isSuperAdmin: true }, branchScope, parsed);
  const productIds = [...new Set(parsed.items.map((line) => line.productId))];
  await assertNotDropshipLinked(tx, session.tenantId, productIds);
  const products = await tx.product.findMany({ where: { tenantId: session.tenantId, id: { in: productIds } }, select: { id: true, name: true, trackStock: true, status: true } });
  if (products.length !== productIds.length) throw new NotFoundError("One of the selected products was not found");
  for (const product of products) {
    if (!product.trackStock) throw new HttpError(400, `"${product.name}" doesn't track stock`);
    if (product.status !== "active") throw new HttpError(400, `"${product.name}" is archived`);
  }
  return { destination: r.destination, locationId: r.targetId, fromLocationId: r.fromId };
}

/** Records one Goods Received note inside the caller's transaction: the receipt, its stock movements
 * and earmarks. receivedBy and the GRN number belong to `actor`; the destination grants are checked
 * against `session`. A note already recorded under this id is left as it is (created: false). */
export async function recordGoodsReceivedInTx(
  tx: Prisma.TransactionClient,
  session: MobileSession,
  actor: { employeeId: string; branchScope: string | null; mobileDeviceSequence: number | null },
  parsed: GoodsReceivedInput,
): Promise<{ receiptId: string; created: boolean }> {
  const receiptId = parsed.id.startsWith("sreceipt_") ? parsed.id : `sreceipt_${parsed.id}`;
  const { tenantId } = session;
  const notes = parsed.notes || null;
  const now = new Date();
  {
    if (await tx.stockReceipt.findUnique({ where: { id: receiptId }, select: { id: true } })) return { receiptId, created: false };

    const r = await resolveTarget(tx, session, actor.branchScope, parsed);

    // Same product twice = one combined line.
    const quantities = new Map<string, number>();
    for (const line of parsed.items) quantities.set(line.productId, (quantities.get(line.productId) ?? 0) + line.quantity);
    const productIds = [...quantities.keys()];
    await assertNotDropshipLinked(tx, tenantId, productIds);
    const products = await tx.product.findMany({ where: { tenantId, id: { in: productIds } }, select: { id: true, name: true, trackStock: true, allowNegativeStock: true, status: true } });
    if (products.length !== productIds.length) throw new NotFoundError("One of the selected products was not found");
    for (const product of products) {
      if (!product.trackStock) throw new HttpError(400, `"${product.name}" doesn't track stock`);
      if (product.status !== "active") throw new HttpError(400, `"${product.name}" is archived`);
    }
    const productById = new Map(products.map((p) => [p.id, p]));
    const figures = await stockFigures(tx, tenantId, r, productIds);
    const locations = await tx.location.findMany({ where: { tenantId, id: { in: [r.targetId, ...(r.fromId ? [r.fromId] : [])] } }, select: { id: true, locationName: true, locationType: true } });
    const target = locations.find((l) => l.id === r.targetId)!;
    const from = r.fromId ? locations.find((l) => l.id === r.fromId)! : null;

    // Every check before any write, so a short line never leaves half a receipt.
    for (const productId of productIds) {
      const product = productById.get(productId)!;
      const quantity = quantities.get(productId)!;
      const f = figures.get(productId)!;
      if (r.destination === "main_store_transfer") {
        // DESKTOP's distributeMainStoreStockCore refuses regardless of allowNegativeStock.
        if (f.available! < quantity) {
          throw new HttpError(400, `Not enough stock of "${product.name}" at the Main Store. Earmarked for this storefront: ${f.earmarked}, unallocated: ${f.available! - f.earmarked}, requested: ${quantity}`);
        }
      } else if (from) {
        await assertCanDecrease(tx, tenantId, product, from, f.fromOnHand ?? 0, quantity);
      }
    }

    const sequence = await ensureEmployeeMobileSequence(tx, tenantId, actor.employeeId, actor.mobileDeviceSequence);
    const receiptNumber = await mintMobileDocumentNumber(tx, tenantId, sequence, "GRN", 6);
    const base = { tenantId, referenceType: "stock_receipt", referenceId: receiptId, performedBy: actor.employeeId, notes, now };
    const items: ReceiptItem[] = [];

    for (const productId of productIds) {
      const quantity = quantities.get(productId)!;
      const f = figures.get(productId)!;
      const move = (m: { locationId: string; movementType: string; quantityChange: number; previousQuantity: number; allocationStorefrontId?: string | null; allocationExplicit?: boolean }) =>
        writeStockMovement(tx, { ...base, ...m, id: `movement_${randomUUID()}`, productId });

      if (r.destination === "main_store_transfer") {
        const fromEarmark = Math.min(f.earmarked, quantity);
        const fromUnallocated = quantity - fromEarmark;
        let mainOnHand = f.fromOnHand ?? 0;
        if (fromEarmark > 0) {
          await move({ locationId: r.fromId!, movementType: "transfer_out", quantityChange: -fromEarmark, previousQuantity: mainOnHand, allocationStorefrontId: r.targetId, allocationExplicit: true });
          await adjustEarmark(tx, tenantId, productId, r.targetId, -fromEarmark, now);
          mainOnHand -= fromEarmark;
        }
        if (fromUnallocated > 0) {
          await move({ locationId: r.fromId!, movementType: "transfer_out", quantityChange: -fromUnallocated, previousQuantity: mainOnHand, allocationStorefrontId: null, allocationExplicit: true });
        }
        await move({ locationId: r.targetId, movementType: "transfer_in", quantityChange: quantity, previousQuantity: f.targetOnHand });
      } else if (r.destination === "location_transfer" || r.destination === "main_store_return") {
        await move({ locationId: r.fromId!, movementType: "transfer_out", quantityChange: -quantity, previousQuantity: f.fromOnHand ?? 0 });
        await move({
          locationId: r.targetId,
          movementType: "transfer_in",
          quantityChange: quantity,
          previousQuantity: f.targetOnHand,
          // Back into the Main Store's unallocated pool, not earmarked for the sender (DESKTOP's rule).
          ...(r.destination === "main_store_return" ? { allocationStorefrontId: null, allocationExplicit: true } : {}),
        });
      } else {
        await move({
          locationId: r.targetId,
          movementType: "purchase",
          quantityChange: quantity,
          previousQuantity: f.targetOnHand,
          ...(r.destination === "main_store" ? { allocationStorefrontId: r.allocationStorefrontId, allocationExplicit: true } : {}),
        });

      }

      // previous/new = the receiving side (the bucket for main_store); mainStore* = the sending side.
      const sendingBefore = r.fromId ? (f.fromOnHand ?? 0) : null;
      items.push({
        id: `sreceipti_${randomUUID()}`,
        productId,
        quantityReceived: quantity,
        previousQuantity: f.current,
        newQuantity: f.current + quantity,
        mainStorePreviousQuantity: sendingBefore,
        mainStoreNewQuantity: sendingBefore !== null ? sendingBefore - quantity : null,
        createdAt: now.toISOString(),
      });
    }

    await tx.stockReceipt.create({
      data: {
        id: receiptId,
        tenantId,
        deviceId: OWNER_APP_DEVICE_ID,
        stockRequestId: null,
        receiptNumber,
        locationId: target.id,
        allocationStorefrontId: r.allocationStorefrontId,
        receivedBy: actor.employeeId,
        notes,
        items: items as unknown as Prisma.InputJsonValue,
        localCreatedAt: now,
        localUpdatedAt: now,
      },
    });
    return { receiptId, created: true };
  }
}

type ReceiptRow = Prisma.StockReceiptGetPayload<Record<string, never>>;

async function describe(tx: Prisma.TransactionClient, tenantId: string, rows: ReceiptRow[]) {
  const ids = rows.map((r) => r.id);
  const [locations, employees, transferMoves] = await Promise.all([
    tx.location.findMany({ where: { tenantId }, select: { id: true, locationName: true, locationType: true } }),
    tx.employee.findMany({ where: { tenantId, id: { in: [...new Set(rows.map((r) => r.receivedBy))] } }, select: { id: true, firstName: true, lastName: true } }),
    // "Transfer from …" is derived from the receipt's own transfer_out movements — same as DESKTOP.
    ids.length
      ? tx.stockMovement.findMany({
          where: { tenantId, referenceType: "stock_receipt", referenceId: { in: ids }, movementType: "transfer_out" },
          select: { referenceId: true, locationId: true },
          distinct: ["referenceId"],
        })
      : Promise.resolve([]),
  ]);
  const location = new Map(locations.map((l) => [l.id, l]));
  const employee = new Map(employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]));
  const fromByReceipt = new Map(transferMoves.map((m) => [m.referenceId!, m.locationId]));

  return rows.map((row): MobileGoodsReceivedListItem & { rawItems: ReceiptItem[] } => {
    const rawItems = Array.isArray(row.items) ? (row.items as unknown as ReceiptItem[]) : [];
    const from = location.get(fromByReceipt.get(row.id) ?? "");
    return {
      id: row.id,
      receiptNumber: row.receiptNumber,
      locationName: location.get(row.locationId)?.locationName ?? "Unknown location",
      allocationStorefrontName: row.allocationStorefrontId ? (location.get(row.allocationStorefrontId)?.locationName ?? null) : null,
      sourceType: !from ? "purchase" : NON_STOREFRONT_TYPES.has(from.locationType) ? "transfer" : "location_transfer",
      transferFromLocationName: from?.locationName ?? null,
      receivedByName: employee.get(row.receivedBy) ?? "—",
      itemCount: rawItems.length,
      totalQuantityReceived: rawItems.reduce((sum, i) => sum + (i.quantityReceived ?? 0), 0),
      notes: row.notes,
      createdAt: row.localCreatedAt.toISOString(),
      rawItems,
    };
  });
}

/** Branch-scoped employees see only their own storefront's receipts (DESKTOP's listStockReceipts). */
export async function listGoodsReceived(session: MobileSession, query: unknown): Promise<{ receipts: MobileGoodsReceivedListItem[]; total: number }> {
  const { search, page } = listQuerySchema.parse(query);
  return withTenantContext(session.tenantId, async (tx) => {
    const actor = await loadActorScope(tx, session);
    const where: Prisma.StockReceiptWhereInput = {
      tenantId: session.tenantId,
      ...(actor.branchScope ? { locationId: actor.branchScope } : {}),
      ...(search ? { receiptNumber: { contains: search, mode: "insensitive" } } : {}),
    };
    const [rows, total] = await Promise.all([
      tx.stockReceipt.findMany({ where, orderBy: { localCreatedAt: "desc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
      tx.stockReceipt.count({ where }),
    ]);
    const described = await describe(tx, session.tenantId, rows);
    return { receipts: described.map(({ rawItems: _items, ...rest }) => rest), total };
  });
}

export async function getGoodsReceived(session: MobileSession, id: string): Promise<MobileGoodsReceived> {
  return withTenantContext(session.tenantId, async (tx) => {
    const actor = await loadActorScope(tx, session);
    const row = await tx.stockReceipt.findUnique({ where: { id } });
    // "Not found" for another branch's receipt too, same as DESKTOP's buildStockReceipt.
    if (!row || row.tenantId !== session.tenantId || (actor.branchScope && row.locationId !== actor.branchScope)) {
      throw new NotFoundError("Goods received note not found");
    }
    const [described] = await describe(tx, session.tenantId, [row]);
    const { rawItems, ...header } = described!;
    const products = await tx.product.findMany({ where: { tenantId: session.tenantId, id: { in: rawItems.map((i) => i.productId) } }, select: { id: true, name: true, sku: true } });
    const product = new Map(products.map((p) => [p.id, p]));
    return {
      ...header,
      items: rawItems.map((i) => ({
        productId: i.productId,
        productName: product.get(i.productId)?.name ?? "Deleted product",
        sku: product.get(i.productId)?.sku ?? "",
        quantityReceived: i.quantityReceived,
        previousQuantity: i.previousQuantity,
        newQuantity: i.newQuantity,
        mainStorePreviousQuantity: i.mainStorePreviousQuantity ?? null,
        mainStoreNewQuantity: i.mainStoreNewQuantity ?? null,
      })),
    };
  });
}
