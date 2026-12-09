# BankResaneh — Central Cloudflare Architecture Plan

## Accepted product direction

Keep the current application UI and its successful PDF/social workflows. The goal is a single shared archive for the web/PWA, Windows EXE and Android APK, not three independent data stores. All clients must use the same authenticated API and the same canonical database. A client must never silently fall back to writing a different archive while it is configured for central mode.

## Verified current state

- The current Next.js application can be built for Cloudflare Workers through the explicit OpenNext build.
- The Worker is currently the web/frontend host and Next.js route-handler host.
- The current primary data/auth service is still a separate Bun API using `bun:sqlite`.
- The current Render/Cloudflare deployment notes require the Bun API to have persistent writable storage for its SQLite DB and media. A normal ephemeral service filesystem is not durable.
- The legacy `worker/` implementation is not the current API and must not be pointed at the live QA archive as a shortcut.
- Electron already has central API URL selection; it does not itself make the remote database durable.
- PWA service worker caching is intentionally shell/offline-fallback only. It does not cache or persist canonical archive records.

## Target Cloudflare architecture

- **Workers:** host the public web/PWA and the central HTTPS API.
- **D1:** canonical relational database for shows, users, sessions, permissions, genres, audit/activity, report settings and metadata.
- **R2:** canonical object storage for programme images, avatars, attachments, PDFs, backups and (if practical after testing) video files.
- **Queues or Workflows (only if needed):** asynchronous image processing, video conversion, imports and bulk jobs; do not add them until a measured workload needs them.
- **All clients:** PWA, EXE and APK call the same API base. Local storage may be used only for explicitly labelled offline cache/queue, never as a competing source of truth.

D1 is a suitable candidate for a 10,000-record archive, but actual capacity and cost must be checked against current Cloudflare limits, data size, read/write patterns and expected concurrency before production cutover. Current published limits: D1 Free is 500 MB per database and 5 GB total per account, with 5 million rows read/day and 100,000 rows written/day; Workers Free allows 100,000 requests/day and 10 ms CPU per invocation. These are useful for development and a modest pilot, not an unlimited production guarantee. Workers Paid currently starts at $5/month; evaluate it only if measured usage or limits require it. R2 is the better fit for binary media; its published free monthly allowance is 10 GB storage, 1 million Class A and 10 million Class B operations, with no egress charge. Avoid storing large image/video blobs in D1. R2 Standard storage pricing is scheduled to change for new subscriptions from Jan 1, 2027, so recalculate cost at setup.

## Interim object-storage choice and ORM decision

The owner has no international credit/debit card or supported wallet payment method at present. Use **Backblaze B2 Free as an integration pilot**, not as a production migration yet. Backblaze's official help documentation states that the first 10 GB is free and no billing method is required to start exploring B2. Use the S3-Compatible API for the application adapter; keep credentials in server-side environment secrets only. The current media-storage implementation is filesystem-only and does not yet support B2, so do not claim remote persistence until upload, download, range-read, delete, quota/usage, and restore tests pass.

Official references:
- https://help.backblaze.com/hc/en-us/articles/360047815993-Does-the-B2-S3-Compatible-API-support-Pre-Signed-URLs
- https://www.backblaze.com/docs/cloud-storage-about-backblaze-b2-cloud-storage
- https://www.backblaze.com/cloud-storage/pricing

**Prisma decision:** do not add Prisma just to obtain a database. Prisma is an ORM/schema toolkit, not a database host. The current Bun API uses SQLite directly and the repository db:push script confirms there is no active Prisma schema. For the proposed Cloudflare D1 backend, choose a D1-compatible query/ORM layer only after validating the needed Bun/Worker runtime and migration behavior. Avoid running Prisma and a separate SQL abstraction in parallel without a clear need. D1 remains the canonical relational DB candidate; B2 is only for object files. A future R2 switch should remain possible through the same S3-compatible storage adapter.

## Safe migration sequence

1. Keep QA and the current 1,300-record archive unchanged. Capture a consistent SQLite backup and a media manifest with checksums.
2. Inventory every table, index, foreign key, migration/compatibility rule, auth/session behavior, report setting, activity record and file reference in the current Bun API.
3. Create a versioned D1 schema and a separate Cloudflare API adapter. Preserve current authorization semantics and role rules; do not transplant the legacy Worker auth implementation.
4. Build an export/import utility that maps SQLite rows to D1 and media files to R2. Make it idempotent and produce row counts plus checksums for verification.
5. Import a copy of QA data into isolated D1/R2 test resources. Compare counts, representative full records, users/roles, images, attachments, reports and audit history.
6. Run the same API contract tests against both backends. Exercise create/edit/delete, login/session expiry, permission checks, search, image replacement, PDF/Excel, social publishing and backups.
7. Add a reversible cutover switch. During validation, the existing SQLite backend remains authoritative. Do not dual-write production data until consistency and failure recovery are tested.
8. Point QA PWA and one test EXE/APK at the D1/R2 API. Verify that a manager edit is visible on every client and survives Worker redeploys and client reinstalls.
9. Only after user acceptance, take a final backup, perform the controlled production migration, and point all released clients to the single central API.
10. Keep scheduled backups, restore drills, storage usage alerts and a documented rollback procedure.

## Product improvements accepted for the finishing pass

- Improve Persian/Arabic search normalization and search across all useful archive fields while preserving active genre/filter constraints.
- Add clear source/provenance and review status for imported metadata; do not silently treat inferred decor/style as verified facts.
- Correct IMDb metadata matching: verify the exact title and source description before translating; never substitute a generic or guessed synopsis.
- Show archive completeness and identify missing/contradictory fields.
- Detect possible duplicate programmes before saving.
- Keep an auditable field-level change history with prior-value restoration for authorized users.
- Make user avatar, last-login and activity reporting reliably visible to the manager.
- Ensure Excel exports include both official logos and a proper masthead.
- Keep the accepted PDF layout and social-post visual design stable; change them only to fix a verified defect.
- Add a compact optional “AI review” action in the edit form. It may suggest translations, source matches and categories with evidence, but must never write changes without user confirmation.

## Release gate

No final EXE/APK release is declared central-ready until PWA, EXE and APK are all verified against the same D1/R2-backed API, and an edit made from one client is visible from the other two after reload. A successful Worker frontend build alone does not satisfy this gate.
