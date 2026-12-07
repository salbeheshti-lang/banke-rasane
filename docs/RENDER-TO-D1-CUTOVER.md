# Render → Cloudflare D1 archive migration

## Source service verified

The connected Render workspace has a service named `bankresaneh-preview-api`:
- Service ID: `srv-dc17bcff3r2c73bsbg30`
- URL: `https://bankresaneh-preview-api.onrender.com`
- Current branch: `fix/preview-mobile-menu-auth-archive-2026-11-27`
- Runtime: Docker, API health path `/api/health`, free plan.
- Auto deploy is enabled for commits to that branch. Migration changes must therefore remain isolated until reviewed.

The API implementation is Bun + SQLite, not a D1-compatible Worker. It uses scrypt password hashes, sliding sessions, and a broad endpoint surface. A direct switch to the old Worker would break login and features.

## Destination verified

Cloudflare D1 `bankresaneh-test` (UUID `b291597f-ca96-4a78-8d5d-35975d184df0`) has the main tables but is currently empty. The live preview Worker still points to Render. The D1 `shows` schema was found to be missing `image_updated_at`, which the current Bun API uses. The additive schema parity migration was applied to this empty test D1 on 2026-12-07: `image_updated_at`, supporting indexes, and migration-ledger tables are present. Post-migration row counts remain zero. No archive/user data was written.

## Export requirements

The source export must be created by the running Bun API process (the Render service's SQLite file is not directly accessible through the Render management API). The export must include:
- users (including password hashes only inside a protected, encrypted migration archive),
- shows and all show metadata,
- custom_genres, genre_files,
- user_suggestions, activity_log,
- sessions (sessions should normally be omitted and all users asked to sign in again after cutover),
- report/suggestion settings and report logo files,
- image_data and any local media bytes,
- counts, schema version, and SHA-256 checksums.

Do not expose a public unauthenticated dump endpoint. A temporary export route must require a super-admin session and a one-time migration secret stored as a Render secret; it must stream bounded chunks and never log or return the secret. Password hashes must not be sent to a browser. Prefer a server-to-server encrypted transfer or a locally downloaded encrypted archive.

## Import requirements

- Import into a staging D1 database first, never into the live preview by default.
- Preserve user IDs and show numbers.
- Normalize retired `editor` role values to `manager` only after verifying the current authorization contract; do not silently broaden permissions.
- Do not import old sessions. Invalidate them and require a normal login after cutover.
- Use prepared/bound statements and idempotent chunk IDs.
- Compare per-table row counts, show number sets, and checksums before marking a run verified.
- Keep the Render source untouched and available for rollback until the new backend passes acceptance tests.

## Media storage blocker

Cloudflare R2 is not enabled on the account; the account API currently returns the explicit message “Please enable R2 through the Cloudflare Dashboard.” D1 already contains a `media_objects` metadata table, but it does not provide scalable object storage for large video uploads. Until a storage backend is explicitly enabled, keep existing externally hosted media URLs intact and do not claim that newly uploaded large videos are centrally stored. Small blobs must still respect D1 row/request limits. Do not silently drop media or store video bytes in D1.

## Cutover acceptance gates

1. Full route parity for the current API, including auth, profile, users, shows, genres, settings, images, videos, suggestions, analytics, permissions and rate limits.
2. Scrypt-compatible password verification or a safe staged password-hash migration. Never replace existing hashes with a weaker hash.
3. Two independent clients can read and write the same central data.
4. Image and video retrieval works after restart and across clients.
5. Official channel publishing is restricted to manager/designated admins; viewers can publish only to their own verified Bale/Telegram destinations and cannot edit prepared content.
6. Health, row counts, integrity checks and rollback have all passed.

## Current safety status

- Render source data has not been changed and no export was run.
- D1 schema-only migration completed; all checked data row counts remain zero (users, shows, sessions, custom_genres, media_objects, activity_log).
- `shows.image_updated_at` is now present and the migration ledger tables/indexes exist.
- No D1 archive rows were written, no live Worker binding was changed, and no deploy or release was triggered.
- R2 is not enabled on this Cloudflare account, so large uploaded media cannot yet be moved into Cloudflare object storage.
