# Backblaze B2 — durable media storage

## Production architecture

- Cloudflare D1 (`bankresaneh-central`) is the permanent source of truth for programme records, users, permissions, settings, activity and media metadata.
- Backblaze B2 is the permanent object store for images, videos, PDFs, documents, exports and backups.
- The Cloudflare Worker uses `src/lib/central-b2.ts` for central media operations.
- The Render API is stateless and must use the same production B2 bucket for any media API operations. It must not depend on container-local files or a Render disk.
- PWA, EXE and APK clients never contain B2 credentials. They access media through authenticated application APIs and short-lived signed URLs.

## Separate buckets

| Environment | Bucket | Purpose |
|---|---|---|
| QA | `bankresaneh-media-test` | Test data only; never production media |
| Production | `bankresaneh-media-prod` | Permanent production media |

The production bucket name is declared in configuration but must be created in Backblaze in region `us-east-005` before production is enabled. Do not point production at the QA bucket.

## Configuration

Non-secret Cloudflare Worker variables in the root `wrangler.jsonc`:

| Name | Production value |
|---|---|
| `B2_ENDPOINT` | `https://s3.us-east-005.backblazeb2.com` |
| `B2_BUCKET` | `bankresaneh-media-prod` |
| `B2_REGION` | `us-east-005` |

Create bucket-restricted application keys for production. Configure the following secrets in Cloudflare Worker secrets and in the Render Main API service environment. Use separate application keys for the two runtimes, both restricted to the production bucket:

- `B2_KEY_ID`
- `B2_APPLICATION_KEY`

Never put credentials in Git, source code, PWA/EXE/APK configuration, logs, screenshots or chat messages. The Render Blueprint declares the secret names with `sync: false`; values must be entered in the Render service's secret environment.

## No temporary production fallback

The API local filesystem adapter is available only in development/test environments. In `NODE_ENV=production`, startup fails closed if B2 is not fully configured. Partial B2 configuration also fails closed. This prevents uploads from appearing successful while writing to an ephemeral container filesystem.

Do not attach a Render disk as a substitute for B2. A Render restart, redeploy or instance replacement must not affect durable user data.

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
- the production bucket exists in the declared region;
- separate bucket-restricted keys are configured in Cloudflare and Render;
- B2 upload, read, range-read, metadata/checksum verification and delete tests pass against the production bucket;
- D1 backup checkpoint and restore procedure are verified;
- the production D1 schema migration has been reviewed and explicitly approved.

QA credentials and the QA bucket must never be reused for production.