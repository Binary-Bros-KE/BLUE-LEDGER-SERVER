# After Sales

Customer repair cases are independent of invoices, returns, stock receipts, and financial balances. The service records who covers the repair cost; it does not charge the customer or post an expense.

## Record and workflow

Each case links one existing customer and one existing product, with snapshots of the customer name/phone and product name/SKU. It contains date received, purchase receipt date, warranty (valid/expired), product issue, how to repair, cost covered by (customer/company), date repaired, return-to-customer date, and remarks.

Received -> Repairing -> Repaired -> Returned -> Completed. Each action advances exactly one stage. The creation form does not ask for repair or return dates. Mark repaired opens a dialog for the repair date and work performed; Return to customer asks for the return date. Each action saves its date and status atomically. Repaired requires a repair description and repair date; Returned requires the return date. Dates must be valid and chronological. Details remain editable, including on completed cases, but completed status cannot regress. Creation, edits, and status changes append an actor/time event in the same transaction.

Both clients offer stage counts/filters, customer/product/issue search, searchable directory pickers, a detail timeline, and a collapsed service history. Customer and product names wrap on small screens.

## Permissions and visibility

Every active employee can view After Sales and its tenant-wide cases. Changes require either the Super Admin role or the employee-specific `afterSalesCrud` flag, labelled **After Sales CRUD**. Super Admins set this switch in Employees (desktop employee form; mobile Manage Access). It defaults off, syncs in both directions with employees, and is independent of role permissions. Legacy `after_sales` role grants do not authorize changes. Create, edit and stage actions check the live employee record; device sync checks the last audit actor before accepting a changed case. Exact unchanged sync retries remain safe after revocation.

## Storage and synchronization

- PostgreSQL: after_sales / Prisma AfterSalesCase, protected by tenant RLS and explicit tenant filters.
- Desktop SQLite: migration 125, after_sales, customer/product foreign keys, sync metadata, and insert/update outbox triggers.
- Desktop IPC: after-sales:list, lookups, create, update, advance via blueLedger.afterSales.
- Device API: POST /after-sales/list, /lookups, /create, /update, /advance, authenticated with device credentials and a live employee permission check.
- Mobile API: GET /mobile/after-sales and /lookups; POST /mobile/after-sales; PATCH /mobile/after-sales; POST /mobile/after-sales/advance.

Desktop writes work offline and enter the existing outbox. The after_sales entity participates in push/pull, cursor/count diagnostics, dependency recovery, and Cloud Sync conflict review. Customers/products synchronize before cases. Phone writes update syncedAt so all desktops receive them in their next delta pull. The phone reads the same cloud records and refreshes on focus, manually, and every 30 seconds while its tab is open. Phone creation/editing requires connectivity, consistent with the app's existing server-backed forms.

Updates carry an expected version. The server serializes phone and sync changes for a case with the same transaction advisory lock. Stale edits produce a conflict instead of silently replacing newer details. Desktop pull preserves dirty local repairs until push/conflict resolution. An exact retry preserves the original case ID; advancing an already-advanced stage requires refresh rather than creating another audit event.

## Release order

1. Deploy the server migration with npm run prisma:deploy, generate Prisma Client, build, and restart the server using the normal deployment process.
2. Deploy the mobile build and release the updated desktop build. SQLite migration runs on desktop startup.
3. Enable After Sales CRUD on the intended employees. Sync desktop permissions before use; refresh/sign in again to update visible actions.
4. On a staging tenant, create on phone -> sync desktop -> edit offline on desktop -> reconnect -> refresh phone. Then edit the same case independently on both devices and verify Cloud Sync presents the conflict without losing either snapshot.

Older desktop builds continue syncing their existing entities; they gain this tab/table only after updating. Deploy server support before either new client. No existing business rows are rewritten by either migration.

## Verification

- DESKTOP/tests/after-sales.test.ts exercises all real SQLite migrations, offline CRUD, stage/date/permission/reference checks, audit history, bookkeeping, and real sync-engine payload/pull mapping.
- tests/after-sales-service.test.mjs exercises the real server service with an isolated in-memory transaction adapter (no production writes).
- tests/after-sales-sync.test.mjs covers retry, stale desktop/mobile conflicts, status regression, and same-millisecond edits.
- Production builds/typechecks run for all three applications (mobile uses webpack in this shared-node_modules worktree because Turbopack rejects its symlink). Browser checks cover 320/390/900/1280px, long names, pickers, modal overflow, and failed-save retry identity.

The PostgreSQL Prisma model is validated; a staging PostgreSQL migration and live-device smoke test are release checks, not replaced by the in-memory service tests.
