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
