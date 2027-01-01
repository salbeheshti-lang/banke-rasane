# Main-first release and later VPS migration

Date: 2026-12-29

Current audit supplement: [docs/MAIN-DATA-AUDIT-2027-01-02.md](MAIN-DATA-AUDIT-2027-01-02.md) records the latest read-only Main D1 and B2 configuration inventory.
Repository source of truth: `main`
Current release line: `5.4.7`

## Non-negotiable project decisions

- `main` is the only product source of truth. Do not revive QA or create a QA application.
- Do not publish a release until the same verified backend is used by Web, PWA, EXE, and APK.
- The immediate release target remains the current Main architecture: Cloudflare Worker + Main D1 + existing private B2. Do not block this release on purchasing or migrating to a VPS. The VPS is the planned next-stage migration after the current release is stable and real user activity/data have accumulated. Never mistake the Worker URL for a VPS URL.
- Do not rebuild the product. Preserve the existing Next.js UI, Electron wrapper, PWA assets, API contracts, role model, media-processing pipeline, and release/update workflows wherever possible.
- Keep existing Cloudflare D1 and B2 data intact until migration is verified and a rollback window has passed.
- During the later VPS migration, B2 remains the initial object store for images/videos. Moving media bytes onto the VPS is a separate, later cutover because it changes disk, bandwidth, backup, and restore requirements. No 100GB quota is to be introduced.
- Never commit VPS passwords, SSH private keys, PostgreSQL passwords, B2 keys, signing keys, or provider tokens.

## Current release architecture (before VPS migration)

The first public release is to be delivered on the already-running Main stack: Web/PWA/EXE/APK -> Main Cloudflare Worker -> Main D1, with private Backblaze B2 for media objects. Main remains the only source of truth. No QA application, QA database, or new B2 bucket is to be created. The current release must pass acceptance before publication; VPS preparation proceeds in parallel.

## Target architecture for the later VPS-backed migration

```
Web / PWA / EXE / APK
        |
        | HTTPS, one canonical app origin
        v
Caddy reverse proxy + TLS
        |
        v
Existing Next.js standalone application
        |
        +---- Existing application/API contracts
        |
        v
VPS-native central API (port Main central routes and preserve response contracts)
        |
        +---- PostgreSQL on the same VPS (private network only)
        |
        +---- Backblaze B2 for media objects (temporary first-stage object store)
        |
        +---- Existing external AI/search providers through server-side secrets
```

After the current release is in operation, the later migration will move application records, users, roles, permissions, activity, settings, and other relational data to PostgreSQL on the Iran VPS. Media objects remain in the existing private B2 bucket initially, unless a separately approved capacity and cost assessment supports moving them. The database must never be exposed directly to the public internet.

## Why this is not a simple domain change

The current Main backend and Electron server settings are Worker-specific:
- `electron/central-server.cjs` writes `mode: cloudflare-worker`.
- Its health check requires `provider: cloudflare-d1`.
- `src/lib/central-api-url.ts` only routes through the configured origin when the mode is `cloudflare-worker`.
- Main currently uses a Cloudflare Worker with a D1 binding. `src/lib/central-d1.ts` returns only a D1 binding and performs authentication directly against D1. The Main health route reports `provider: cloudflare-d1`. The catch-all API proxy deliberately returns 503 in the Cloudflare runtime instead of forwarding arbitrary API paths.
- The legacy `mini-services/api-service/index.js` opens a local SQLite database using `bun:sqlite`; its existing migration manifest covers its own SQLite tables, not the complete Main D1 schema.

Therefore a domain purchased for the VPS cannot safely be pasted into the existing setting yet. This requires an actual VPS/PostgreSQL backend and a backend-neutral Main data-access layer, not just changing DNS or reusing the old desktop SQLite API.

## Migration approach: preserve and adapt, do not rewrite

1. Inventory all Main `src/app/api/central/v1/**` routes and map each operation, permission gate, response shape, and side effect. The current GitHub code search finds 60 source/test files referencing `getCentralDatabase()`. Main central routes currently call the D1 helper directly; they are not thin wrappers around the legacy Bun API.
2. Audit the legacy `mini-services/api-service/index.js` before reuse. It is Bun + `bun:sqlite`, has its own SQLite schema and local session model; it is not a drop-in replacement for the Main D1 backend and must not be pointed at production data as-is.
3. Extract a backend-neutral repository/service layer from the Main central route logic, preserving the existing API paths, JSON shapes, permission checks, owner immutability rules, and audit behavior. Implement PostgreSQL storage for that layer. Keep the current D1 adapter temporarily for rollback and parity tests.
4. Create versioned PostgreSQL schema migrations for every required table, unique constraint, index, role/permission field, audit record, and settings table. Include tests for transaction and concurrency semantics.
5. Build an idempotent D1-to-PostgreSQL export/import with row counts, stable IDs, timestamps, relationships, and deterministic checksums. Do not overwrite or delete the source.
6. Add a VPS health endpoint that reports application version, database provider (`postgresql`), migration/schema version, and media-store readiness without revealing secrets.
7. Add an explicit `vps` server mode to the desktop settings and a single canonical API-origin resolver used by Web/PWA/EXE/APK. The health checker must distinguish Worker/D1 from VPS/PostgreSQL.
8. Deploy to the VPS first as a staging endpoint on the purchased domain. Test login, role protections, CRUD, reports, media presigning, AI calls, and all API routes against the imported copy.
9. Freeze writes for the cutover window, export the latest Main D1 snapshot, import and reconcile, switch all clients to the VPS origin, then run read/write smoke tests.
10. Keep the D1 snapshot and previous Worker deployment available for rollback. Do not delete the source database or B2 objects during the rollback window.
11. After the later cutover, update the canonical origin for Web/PWA/EXE/APK together and run the cross-client update/upgrade acceptance tests; the first release will have been delivered on the current Main Worker/D1 backend before this later migration.

## VPS baseline for later migration planning

Recommended minimum:
- Ubuntu 24.04 LTS
- 4 vCPU, 8 GB RAM
- 80–120 GB NVMe
- At least 300 GB monthly download allowance (prefer 1 TB or more if priced reasonably)
- Dedicated IPv4, root access, web console, documented backup/snapshot policy
- Provider support that can confirm storage performance, network limits, and recovery procedure

Run PostgreSQL, the app, and the API on the same VPS initially, with PostgreSQL bound to localhost/private Docker network only. Do not run media transcoding concurrently with database-heavy jobs without a queue and resource limits.

## Iran VPS candidate (public price checked 2026-12-29)

PikoHost's published Iran VPS plan 3 currently lists 4 CPU cores, 8 GB RAM, 80 GB NVMe, KVM, dedicated resources, root access, dedicated IPv4, Tehran location, and 200 GB monthly free download traffic for 2,220,000 toman/month. Additional download traffic is listed at 500,000 toman per TB. The provider advertises a 7-day refund for technical service issues. Reconfirm final checkout price, stock, backup/snapshot availability, and support response before purchase; do not prepay annually before a real workload test.

This plan is an economical candidate for the later migration stage only while media objects stay in B2. It is not enough to promise that the entire media archive can be moved onto the same 80 GB disk. If media files must also be on the VPS before first release, measure the exact B2 object total and growth first, then choose a larger disk or separate storage plan.

## Security and operations baseline

- SSH key-only access; disable password SSH after confirming console recovery.
- Firewall: expose only 80/443 and restricted SSH; never expose PostgreSQL.
- Caddy or Nginx with automatic TLS renewal.
- PostgreSQL daily logical backups plus provider snapshots; keep at least one encrypted backup outside the VPS.
- Perform and document a restore test before cutover.
- Store secrets in server environment/secret files with restrictive permissions, not Git.
- Health monitoring, disk alerts, CPU/RAM monitoring, log rotation, and an incident/rollback runbook.
- Keep app, database, and media backup policies separate.

## VPS migration gates (after current release)

- [ ] Current Main Web/PWA/EXE/APK release is stable and its data is backed up.
- [ ] VPS account and server purchased by the owner; access delivered securely.
- [ ] Domain DNS and HTTPS operational.
- [ ] PostgreSQL schema migrations and D1 import tested on a disposable copy.
- [ ] Data reconciliation passes: counts, IDs, relationships, critical fields, checksums.
- [ ] VPS API contract and health check pass.
- [ ] Owner/super-admin immutability tests pass across all user-management routes.
- [ ] Web and PWA login and CRUD work against VPS.
- [ ] EXE fresh install and upgrade preserve central connection and local user files.
- [ ] APK install and update path tested.
- [ ] Backups and restore tested.
- [ ] After migration, final four outputs are rebuilt from one migration-approved release SHA and point to the same VPS origin.
- [ ] Rollback plan documented and tested.

## Explicit non-goals for this stage

- No new QA app or QA database.
- No new B2 bucket.
- No immediate deletion of Cloudflare D1 or existing B2 data.
- No reimplementation of the UI or role system.
- No 100GB media cap.
- No VPS migration before backup, parity tests, and an approved cutover window.


## Sequencing correction (2026-12-29)

The attached legacy planning notes described QA as the canonical development branch and suggested completing a QA-to-Main merge before release. That plan is superseded. Main is now the sole source of truth; QA is closed and must not be revived. The current release proceeds on Main's Cloudflare Worker + D1 + B2 stack. VPS work is a parallel preparation track and a later migration, not a precondition for this release. The current Main data snapshot is not empty: the latest read-only Main D1 audit (2026-12-29) recorded 1,310 shows, 37 distinct category labels, 4 active users, 354 active media_objects rows, 418 activity_log rows, and one active super-admin. A previous snapshot showed 1,309 shows and 325 media rows; reconcile the table-specific differences rather than assuming they are equivalent. Preserve the actual current snapshot and re-audit at migration time; never use the obsolete claim that Main D1 is empty.
