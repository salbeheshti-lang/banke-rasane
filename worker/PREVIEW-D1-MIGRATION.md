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
