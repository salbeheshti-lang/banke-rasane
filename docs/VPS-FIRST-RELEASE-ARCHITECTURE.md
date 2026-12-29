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
Central API service (adapt existing mini-services/api-service)
        |
        +---- PostgreSQL on the same VPS (private network only)
        |
        +---- Backblaze B2 for media objects (temporary first-stage object store)
        |
        +---- Existing external AI/search providers through server-side secrets
```

The first release is VPS-backed for application records, users, roles, permissions, activity, settings, and other relational data. Media objects remain in the existing private B2 bucket until a separately tested media migration is approved. The database must never be exposed directly to the public internet.

## Why this is not a simple domain change

The current Electron server settings are Worker-specific:
- `electron/central-server.cjs` writes `mode: cloudflare-worker`.
- Its health check requires `provider: cloudflare-d1`.
- `src/lib/central-api-url.ts` only routes through the configured origin when the mode is `cloudflare-worker`.
- Main currently uses a Cloudflare Worker with a D1 binding.

Therefore a domain purchased for the VPS cannot safely be pasted into the existing setting yet. The setting, health check, browser routing, and backend provider need an explicit VPS mode and a compatible health contract before it can be used.

## Migration approach: preserve and adapt, do not rewrite

1. Inventory all Main Worker/D1 routes and the existing Bun API service routes; map every UI operation to its current API contract.
2. Introduce a database adapter boundary in the existing API service. Keep current route and response shapes; add PostgreSQL support without removing the current SQLite test/local adapter.
3. Create versioned PostgreSQL schema migrations for every required table, unique constraint, index, role/permission field, audit record, and settings table.
4. Build an idempotent D1-to-PostgreSQL export/import with row counts, stable IDs, timestamps, relationships, and deterministic checksums. Do not overwrite or delete the source.
5. Add a VPS health endpoint that reports application version, database provider, migration/schema version, and media-store readiness without revealing secrets.
6. Add an explicit `vps` server mode to the desktop settings and a single canonical API-origin resolver used by Web/PWA/EXE/APK.
7. Deploy to the VPS first as a staging endpoint on the purchased domain. Test login, role protections, CRUD, reports, media presigning, AI calls, and all API routes against the imported copy.
8. Freeze writes for the cutover window, export the latest Main D1 snapshot, import and reconcile, switch all clients to the VPS origin, then run read/write smoke tests.
9. Keep the D1 snapshot and previous Worker deployment available for rollback. Do not delete the source database or B2 objects during the rollback window.
10. Publish Web/PWA/EXE/APK only after all clients are verified against the same VPS backend and update/upgrade tests pass.

## VPS baseline for the first release

Recommended minimum:
- Ubuntu 24.04 LTS
- 4 vCPU, 8 GB RAM
- 80–120 GB NVMe
- At least 300 GB monthly download allowance (prefer 1 TB or more if priced reasonably)
- Dedicated IPv4, root access, web console, documented backup/snapshot policy
- Provider support that can confirm storage performance, network limits, and recovery procedure

Run PostgreSQL, the app, and the API on the same VPS initially, with PostgreSQL bound to localhost/private Docker network only. Do not run media transcoding concurrently with database-heavy jobs without a queue and resource limits.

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
