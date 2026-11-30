import { PrismaClient } from "@prisma/client";

/** Single shared client for the tenants registry database — not to be confused with the
 * per-tenant application database clients that'll be introduced when sync/provisioning lands.
 *
 * maxWait: how long a transaction may wait for a free pooled connection before failing with P2028
 * "Unable to start a transaction in the given time". Prisma's default is 2s; the only times this
 * pool has run dry are brief stalls (Postgres restarting after an automatic OS update, a migration
 * locking a busy table during deploy), when every desktop's sync queues at once. 10s lets those
 * requests ride out the stall instead of erroring; normal traffic never waits at all. */
export const prisma = new PrismaClient({ transactionOptions: { maxWait: 10_000 } });
