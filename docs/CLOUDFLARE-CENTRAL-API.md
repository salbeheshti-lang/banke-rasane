# Cloudflare central API migration — 2026-12-07

## Goal

Use the existing Cloudflare account as the temporary shared backend for BankResaneh while the VPS is being selected. Every preview/desktop client must use one canonical API and one shared archive. After the VPS is purchased, the same API contract and migration tooling must allow moving the data without changing the user-facing application.

## Verified Cloudflare state (2026-12-07)

- Account: the connected BankResaneh Cloudflare account.
- Existing D1 database: `bankresaneh-test`.
- D1 UUID: `b291597f-ca96-4a78-8d5d-35975d184df0`.
- Tables present include `users`, `sessions`, `shows`, `custom_genres`, `genre_files`, `media_objects`, `app_settings`, `activity_log`, and `user_suggestions`.
- Current row counts checked: users=0, shows=0, sessions=0, custom_genres=0, media_objects=0. No user/archive data was changed.
- Current live Worker bindings for `bankresaneh-visual-preview` still set `BANKRESANEH_API_BASE` to the Render preview API. The D1 database is not yet the live API data source.
- The old `worker/index.js` is a legacy API implementation. Its auth/session schema and role names do not match the current Bun API contract. It must not be deployed as a replacement without a full compatibility port and tests.
- `worker/wrangler.toml` contains an older D1 UUID and must not be treated as the current deployment configuration.

## Required architecture

1. Cloudflare Worker is the only public API origin for the temporary hosted environment.
2. D1 is the authoritative shared relational database for users, sessions, shows, genres, settings, suggestions and audit records.
3. Media must use a storage abstraction. Small images may be stored in D1 only within verified D1 row/request limits; large images and video must use object storage. Do not silently truncate or discard media.
4. Worker secrets hold signing/encryption keys and provider credentials. Never place secrets in browser bundles, plain Worker vars, Git, or API responses.
5. The frontend and Electron clients use a configurable API origin. No client should maintain an independent archive when central mode is enabled.
6. VPS migration changes the API origin and migrates data/media; it is not merely a URL edit.

## Compatibility gate before switching preview

Port the current API contract, not the legacy Worker contract. At minimum verify:

- `GET /api/health`, login/logout/current user, session expiry and role serialization.
- Shows list/search/get/create/update/delete, pagination, images and video metadata.
- User administration, manager/admin hierarchy, viewer permissions and profile/password flows.
- Custom genres and genre attachments.
- App/report settings, activity log, suggestions and rate limits.
- Image upload/import, image retrieval, video upload/playback and all media URLs.
- PDF/report and social publishing authorization against the same central identity/session.
- Explicit authorization for official-channel publishing (manager or manager-designated admins only) and personal Bale/Telegram destinations (viewer can publish only to their own verified destination; prepared content remains read-only).
- Backups, restore, migration dry-run and rollback.

## Safe rollout sequence

1. Keep the existing preview Worker and Render API untouched while building the D1-compatible API on a separate Worker/branch.
2. Add automated schema/contract tests and seed a disposable test dataset. Do not copy production data into the empty test D1 until the migration is validated.
3. Verify full API parity and media behavior using two independent clients.
4. Take a D1 backup and perform a reversible migration of the current archive, with row counts and media checksums before/after.
5. Change the preview Worker API binding to the new D1 API only after all gates pass.
6. Keep the previous preview API binding available for immediate rollback.
7. When VPS is ready, export D1 data and object storage, import into the VPS database/media store, verify counts/checksums, then switch the API origin. Preserve the old Cloudflare backend read-only until acceptance.

## Non-goals / safety

- Do not overwrite or drop the existing D1 tables during development.
- Do not switch the live preview to the legacy Worker.
- Do not merge the EXE release PR or publish a release as part of this migration.
- Do not claim multi-device sync until two clients have passed a write/read test against the same central database.
