# VPS-first release and migration architecture

Date: 2026-12-29
Repository source of truth: `main`
Current release line: `5.4.7`

## Non-negotiable project decisions

- `main` is the only product source of truth. Do not revive QA or create a QA application.
- Do not publish a release until the same verified backend is used by Web, PWA, EXE, and APK.
- The production application database must live on the purchased Iran VPS before the next public release. Do not publish against a temporary local SQLite database or assume that a Worker URL is a VPS URL.
- Do not rebuild the product. Preserve the existing Next.js UI, Electron wrapper, PWA assets, API contracts, role model, media-processing pipeline, and release/update workflows wherever possible.
- Keep existing Cloudflare D1 and B2 data intact until migration is verified and a rollback window has passed.
- B2 remains the initial object store for images/videos while the database and application API move to the VPS. Moving media bytes onto the VPS is a separate, later cutover because it changes disk, bandwidth, backup, and restore requirements. No 100GB quota is to be introduced.
- Never commit VPS passwords, SSH private keys, PostgreSQL passwords, B2 keys, signing keys, or provider tokens.

## Target architecture for the first VPS-backed release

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

The first release is VPS-backed for application records, users, roles, permissions, activity, settings, and other relational data. Media objects remain in the existing private B2 bucket until a separately tested media migration is approved. The database must never be exposed directly to the public internet.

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
11. Publish Web/PWA/EXE/APK only after all clients are verified against the same VPS backend and update/upgrade tests pass.

## VPS baseline for the first release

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

This plan is the economical first-stage candidate only while media objects stay in B2. It is not enough to promise that the entire media archive can be moved onto the same 80 GB disk. If media files must also be on the VPS before first release, measure the exact B2 object total and growth first, then choose a larger disk or separate storage plan.

## Security and operations baseline

- SSH key-only access; disable password SSH after confirming console recovery.
- Firewall: expose only 80/443 and restricted SSH; never expose PostgreSQL.
- Caddy or Nginx with automatic TLS renewal.
- PostgreSQL daily logical backups plus provider snapshots; keep at least one encrypted backup outside the VPS.
- Perform and document a restore test before cutover.
- Store secrets in server environment/secret files with restrictive permissions, not Git.
- Health monitoring, disk alerts, CPU/RAM monitoring, log rotation, and an incident/rollback runbook.
- Keep app, database, and media backup policies separate.

## Release gates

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
- [ ] Final four outputs built from one release SHA and point to the same VPS origin.
- [ ] Rollback plan documented and tested.

## Explicit non-goals for this stage

- No new QA app or QA database.
- No new B2 bucket.
- No immediate deletion of Cloudflare D1 or existing B2 data.
- No reimplementation of the UI or role system.
- No 100GB media cap.
- No public release before VPS migration and cross-client verification.
