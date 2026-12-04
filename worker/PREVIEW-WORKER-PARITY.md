# Preview Worker API parity inventory

Source of truth audited: `mini-services/api-service/index.js` on
`fix/preview-mobile-menu-auth-archive-2026-11-27`.

This document is an implementation checklist, not a claim that the Worker
already implements these routes. The legacy `worker/index.js` must not receive
Preview traffic until every applicable contract below is implemented and tested.

## Authentication and account contract

- `GET /api/health`: `{ status, time, showsCount }`.
- `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`.
- `GET /api/profile`, `PUT /api/profile`, `PUT /api/auth/change-password`.
- Bearer token is an opaque 32-byte random token encoded as 64 hex characters.
  Session rows use `token`, `user_id`, `created`, `expires`; expiry is
  seven days from creation and must be checked on every authenticated request.
- Password verification must accept all current stored formats:
  - `scrypt$N$r$p$saltHex$keyHex` (current; N=131072, r=8, p=1, key=32 bytes;
    historical N=32768 hashes are also valid and upgrade on successful login).
  - `saltHex$sha256Hex` (legacy salted SHA-256).
  - `sha256Hex` (legacy unsalted SHA-256).
- A successful legacy login upgrades the stored hash to the current scrypt format.
  Do not reset passwords or force a password-rotation flag to make migration work.
- Login throttling: 5 failures in a 15-minute window; block for 180 seconds.
  Counter and block state must persist across Worker restarts and be atomic.
- Inactive users are denied all API access. Authentication failures are 401;
  authenticated but unauthorized requests are 403.
- The API currently models the top-level manager capability using
  `is_super_admin` (first user is protected and elevated). Ordinary admin
  permissions can be restricted by a non-empty `permissions` field; the
  literal `NONE` revokes all. Editor defaults are add/edit/export; viewer has
  no write permissions. Preserve the current permission keys and also verify
  the product's manager-over-admin rule before exposing this as final role UI.

## Archive contract

- `GET /api/shows`, `POST /api/shows`, `PUT /api/shows/:num`,
  `DELETE /api/shows/:num`.
- `GET /api/shows/search` must preserve the frontend's query, filtering,
  pagination, sorting and response-envelope behavior. The Bun API uses FTS5
  with Unicode normalization and a SQL fallback; D1 search must be separately
  tested for Persian text and prefix behavior.
- Preserve all persisted show fields, including
  `operational_capacity`, `program_logo_index`, `program_images`, `videos`,
  `image_data`, `image_mime`, `image_source`, `is_film`, `tags`,
  `country`, and `decor_included`.
- Preserve row-to-API mapping: `operationalCapacity`, `programLogo`,
  `programImages`, `decorIncluded`, `isFilm`, `imageSource`, and
  `hasImage`, plus Persian plural ZWNJ normalization.
- Duplicate protection compares normalized name, IMDb ID and Wikipedia title;
  update excludes the current show ID from duplicate checks.
- Seed imports must preserve stable show IDs and the `seeded_shows` /
  `app_migrations` semantics. Never reseed deleted records or overwrite an
  established archive during service startup.

## Images, videos and attachments

- `GET /api/image/:id`
- `POST /api/import-image`
- `POST /api/fetch-image`
- `POST /api/video/transcode`
- `GET|POST|DELETE /api/genres/:genreId/file`
- Image import performs URL validation/import and optimization; video transcode
  accepts the documented large upload envelope and applies the API's strict
  per-file limits. These cannot be replaced with pass-through URL storage.
- Move binary media to a persistent Preview-only object store (e.g. R2) and
  preserve authenticated read/write behavior, MIME metadata, limits and URLs.
  D1 should store object keys/metadata rather than large media blobs.

## Settings and genres

- `GET|POST /api/settings/report`
- `GET|POST /api/settings/logo`
- `GET|POST /api/settings/suggestions`
- `GET|POST|PUT|DELETE /api/genres`
- Report settings include title, subtitle, organization and reportText.
  Logo upload validates PNG/JPEG and is limited to 5 MiB. Report defaults and
  logo must persist across Worker restarts and match the PDF generator contract.
- Genre update/delete also rewrites or clears affected show categories
  transactionally; the special decor genre updates `decor_included`.

## Users, suggestions, activity and analytics

- `GET|POST /api/users`, `PUT /api/users/:id`, `DELETE /api/users/:id`
- `POST|GET|PUT /api/suggestions`
- `GET /api/activity`
- `GET /api/permissions`
- `POST /api/analytics/track`, `GET /api/analytics/report`
- Preserve user protection rules, permission filtering, profile fields,
  suggestion visibility settings, audit activity, and analytics response
  shapes. Do not rely on coarse `admin/editor` role checks alone.

## Other required behavior

- `POST /api/rate-limit/translate`: atomic per-user bucket; 10 requests per
  60-second window, with `Retry-After` on 429.
- `GET /api/internal/ready`: private startup-token handshake; must not be
  exposed as a public health shortcut.
- CORS must use an explicit Preview allowlist; never use wildcard origins with
  authenticated credentials.
- Preserve JSON envelopes, status codes, binary response headers, cache policy,
  and error semantics. A route returning HTTP 200 is not sufficient parity.

## Blocking technical decision: password verification

The current password format uses Node/Bun scrypt with N=131072, r=8, p=1 and
256 MiB maxmem. Cloudflare Workers WebCrypto does not provide Node's scrypt
primitive. Before implementing login, benchmark a compatible implementation
in the actual Worker runtime and prove it can verify existing hashes within
CPU/memory limits. Do not silently downgrade hashes to PBKDF2, reset users'
passwords, or migrate hashes without successful password verification.
If this cannot be made reliable within Worker limits, retain the current Bun
API for Preview authentication until a user-approved, tested migration design
exists.

## Completion gates

1. Contract tests for every route above, including 401 vs 403, permission edge
   cases, multipart and binary responses, and exact JSON response shapes.
2. Test current and legacy password hashes against known fixtures; verify the
   transparent legacy upgrade path.
3. Import a verified archive snapshot and compare count, stable IDs and
   representative field values with the source API.
4. Test add/edit/delete, duplicate protection, image/logo upload and retrieval,
   PDF settings, suggestions and role restrictions.
5. Restart/redeploy the Worker and repeat login, session, archive and media
   persistence tests.
6. Only after all gates pass may Preview's API base be switched. Production,
   main and any unverified D1 database remain untouched.
