# Durable Cloudflare D1 + Backblaze B2 storage

## Production architecture

- **Cloudflare Worker** runs the hosted application API, authentication and application logic. The Main Worker must not proxy normal application requests to Render.
- **Cloudflare D1** (`bankresaneh-central`) is the permanent source of truth for programme records, users, roles, permissions, settings, activity, report configuration and media metadata.
- **Backblaze B2** (`bankresaneh-media-prod`) is the permanent object store for images, videos, PDFs, genre attachments, exports and backups.
- PWA, EXE and APK clients never contain B2 credentials. They access data through the application API and media through Worker routes backed by B2.
- The Bun API service remains available for local/desktop mode and explicitly selected self-hosted servers. It is not the Main Cloudflare data plane and must not be used as the production D1/B2 storage layer.
- The catch-all API proxy is fail-closed on the Main Worker: if a route has not been implemented on the Worker, it returns an error rather than silently sending the request to a Render service.

## Separate buckets

| Environment | Bucket | Purpose |
|---|---|---|
| QA | `bankresaneh-media-test` | Test data only; never production media |
| Production | `bankresaneh-media-prod` | Permanent production media |

The production bucket is private and uses region `us-east-005`. Do not point production at the QA bucket.

## Main Worker configuration

Non-secret bindings in the root `wrangler.jsonc`:

| Name | Production value |
|---|---|
| `BANKRESANEH_DB_NAME` | `bankresaneh-central` |
| `B2_ENDPOINT` | `https://s3.us-east-005.backblazeb2.com` |
| `B2_BUCKET` | `bankresaneh-media-prod` |
| `B2_REGION` | `us-east-005` |

The Main Worker must not define `BANKRESANEH_API_BASE` pointing to Render. The QA environment is separate and must retain its own D1 database and test bucket until QA cutover is approved.

Create bucket-restricted production application keys and configure these Worker secrets:

- `B2_KEY_ID`
- `B2_APPLICATION_KEY`
- `BANKRESANEH_AUTH_PEPPER` — exactly 32 random bytes encoded as 64 hexadecimal characters.
- `BANKRESANEH_SOCIAL_ENCRYPTION_KEY` — exactly 32 random bytes encoded as 64 hexadecimal characters.

The Main D1 currently contains a legacy scrypt verifier that can be migrated to the peppered verifier on first successful login. Use one stable production pepper and never rotate it without a planned password-verifier migration. Main D1 currently has no encrypted social bot credentials; set the social encryption key before configuring any production bot.

Never put credentials in Git, source code, PWA/EXE/APK configuration, logs, screenshots or chat messages. Do not copy QA encryption/auth secrets into Main by assumption; Main gets its own stable secrets.

## No temporary production fallback

The central media adapter requires complete B2 configuration. Production media must fail closed if B2 is unavailable; it must never silently write to a Render container, local filesystem, or D1 BLOB column.

The Main Worker handles authentication against D1 and media against B2. Render restarts, redeploys or instance replacement must not affect production records or files.

## 100 GiB application quota

The application's 100 GiB limit is an application-level storage quota, not a guarantee that Backblaze storage or transactions are free. Monitor actual B2 usage and billing separately. Enforce the quota through the central media service rather than independently per device.

## Backup and recovery requirements

1. Keep D1 Time Travel enabled and take a named restore checkpoint before every schema migration or bulk import.
2. Export a separate SQL backup of application tables and verify its integrity; FTS indexes may be rebuilt from source records.
3. Keep B2 object metadata in D1, including object key, size, MIME type and SHA-256.
4. Before migration, copy objects without deleting the source, then verify every destination object by size and SHA-256.
5. Keep a recoverable B2 backup/version policy. Do not configure lifecycle rules that permanently delete current objects or previous versions needed for recovery.
6. Never delete or overwrite the source dataset until counts, IDs, field-level hashes and media checksums match and the user explicitly approves cutover.

## Go-live gate

Production migration and Worker deployment remain blocked until:
- Main Worker has the correct Main D1 binding and production B2 endpoint/bucket/region;
- separate production B2 keys, auth pepper and social encryption key are configured as Worker secrets;
- Main API routes use D1 directly and the catch-all does not proxy to Render;
- B2 upload, read, range-read, metadata/checksum verification and delete tests pass against the production bucket;
- D1 backup checkpoint and restore procedure are verified;
- the production D1 schema migration has been reviewed and explicitly approved.

QA credentials and the QA bucket must never be reused for production.
