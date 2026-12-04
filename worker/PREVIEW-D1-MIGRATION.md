# Preview D1 migration preparation

This directory contains a schema baseline derived from the current Bun API service schema.

## Safety boundary

- This migration is additive and creates tables/indexes only.
- It does not import, alter, or delete user accounts, sessions, show records, report settings, or media.
- It is **not deployed** and must not be applied to the database configured by the legacy `worker/wrangler.toml`.
- Before applying it, create or identify a D1 database dedicated to Preview and verify its database ID independently.
- Keep the existing Render API active until the replacement API has passed parity and persistence tests.

## Important implementation gap

A matching schema does not make the legacy `worker/index.js` compatible with the current API. The current service uses Bun SQLite synchronous statements, scrypt password hashes, its own permission checks, and file-backed report settings/logo. A separate Worker API implementation is still required, using D1 prepared statements and an explicitly configured secret for session signing or opaque session tokens.

## Required next steps

1. Provision a Preview-only D1 database; do not reuse an unverified database ID.
2. Apply this migration to that isolated database and inspect every table/column.
3. Implement API parity for authentication, role/permission checks, archive CRUD, images, report settings/logo, genres, suggestions, activity, and rate limits.
4. Move binary media and report logos to Preview-only R2 (or another persistent store); do not store large image/video payloads in D1 rows.
5. Import a verified archive snapshot and compare record counts plus stable IDs/fields.
6. Run authenticated end-to-end tests, then restart/redeploy the Worker and repeat them.
7. Only then change the Preview frontend API base. Production and `main` remain untouched.


## Schema parity notes from source audit

- The current API's `sessions_new` table is a temporary SQLite table used only inside an atomic session migration. It is intentionally not part of the persistent D1 schema.
- The current API's `shows_fts` table is an SQLite FTS5 virtual table with synchronization triggers. D1/SQLite compatibility must not be assumed for this virtual table; the replacement Worker must implement and test an explicit D1-compatible search strategy before traffic is switched.
- The API's `SHOW_COLUMNS` list and all persistent auxiliary tables are covered by the schema CI test. Passing this test validates the schema shape only, not Worker API behavior or D1 runtime compatibility.


## Legacy Worker is not a safe replacement

A source audit of `worker/index.js` against `mini-services/api-service/index.js` found blocking incompatibilities. Do not route Preview traffic to the legacy Worker:

- The Worker uses PBKDF2 with a per-user salt column, while the current API stores/verifies scrypt hashes. Existing accounts cannot authenticate through the Worker without a deliberate, tested hash-verification migration strategy.
- The Worker session schema uses `expires_at`; the current API uses integer `created` and `expires` values. These are not interchangeable without an explicit migration.
- The Worker contains a hard-coded JWT secret. It must be removed; secrets must be provisioned as Worker secrets and never committed.
- Worker authorization uses coarse role checks (admin/editor) and does not implement the current manager/admin hierarchy and per-user permission model.
- The Worker route surface is substantially smaller than the current API. Missing parity includes report settings and organization logo, genre file management, image import/fetch and optimization, video transcode, user/profile/password management, suggestions workflow, activity and analytics endpoints, permissions, translation rate limits, and full archive behavior.
- The Worker show write path omits current fields including operational capacity, tags, country, decor flag, and program-logo index; it also uses a different response envelope in places.
- Current API search uses SQLite FTS5 with triggers. The Worker has a basic LIKE search and is not behaviorally equivalent.

These are release blockers, not cosmetic differences. The existing Worker must be treated as legacy and must not be deployed as the Preview replacement. A new Worker adapter should be built from the current API contract and verified route-by-route with contract tests before any DNS/API-base change.

## Free-tier capacity and security constraints (verified 2026-11-30)

Cloudflare's current published Workers Free / D1 limits relevant to this Preview are:
- D1: 10 databases per account, 500 MB per database, 5 GB aggregate storage, 5 million rows read/day, 100,000 rows written/day, and 50 read subrequests per Worker invocation.
- D1 row/string/BLOB maximum: 2,000,000 bytes. Do not put base64 data URLs or long video payloads in D1 rows.
- Workers Free: 100,000 requests/day, 10 ms CPU time per invocation, 128 MB memory.
- R2 Standard free allocation: 10 GB-month storage, 1 million Class A operations/month, 10 million Class B operations/month, and no egress fees. R2 must be explicitly enabled in the Cloudflare account; keep usage within the free allocation and do not assume unlimited free storage.

Official references:
- https://developers.cloudflare.com/d1/platform/limits/
- https://developers.cloudflare.com/d1/platform/pricing/
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/r2/pricing/

Architecture implications:
- D1 is suitable for the relational archive, users, permissions, sessions, report settings metadata and activity data if query volume remains inside the Free limits.
- Media should use a durable object store such as R2 rather than base64 fields in D1. The current optimized image output can be up to 2 MiB and the edited video path can produce much larger files; D1's 2,000,000-byte row cap makes direct storage unsafe.
- The current password format is scrypt. Workers Free has a 10 ms CPU limit; do not assume a pure-JavaScript scrypt implementation can verify existing hashes within that budget. Preserve the current password hashes and prove a compatible verification design before any auth cutover. Never silently replace scrypt with PBKDF2 or reset users' passwords.
- The existing `worker/wrangler.toml` points to D1 database `banke-rasane-db` (`11e0df45-db9c-4c11-af42-4c5ed1ea1036`). Its ownership and Preview-only status have not been independently confirmed. Do not run migrations against it. A read-only inventory workflow is being added to identify deployed Worker bindings and the database's use without changing resources.

Free-tier quotas are hard limits, not a persistence guarantee for a complete application. The API replacement must surface quota errors safely and must pass archive, role, image/video, PDF, restart and redeploy tests before the Preview frontend is switched.

## Cloudflare credential audit result

A read-only GitHub Actions inventory job was run against the configured account and D1 database ID. The `CLOUDFLARE_API_TOKEN` secret was present (its value was masked and never printed), but Cloudflare rejected the first D1 inventory request with HTTP 401, error code 10000 (\`Authentication error\`). Therefore no D1 database names, IDs or deployed Worker bindings were returned, and the configured database ID is still unverified. No resource was changed.

Before the next D1 inventory or any migration, the repository secret `CLOUDFLARE_API_TOKEN` must authenticate successfully for the configured Cloudflare account and have the required account-level D1 Read and Workers Scripts Read permissions. The existing Preview deployment workflow also needs Workers Scripts Write. Do not paste the token into chat or commit it; update the GitHub Actions secret directly, then rerun the read-only inventory. A 401 must be resolved before proceeding, and the existing D1 ID must remain unused until its Preview-only ownership is confirmed.
