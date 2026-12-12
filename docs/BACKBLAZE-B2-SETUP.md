# Backblaze B2 media storage — QA integration

## Current runtime boundary

The current Cloudflare Worker is a frontend/API proxy. Requests to `/api/*` are forwarded to the Bun API configured by `BANKRESANEH_API_BASE` (currently the Render preview API). The media storage adapter therefore runs in the Bun API process in this interim integration.

**Do not add B2 credentials to the Cloudflare Worker yet.** The Worker does not execute this adapter, and its variables are not automatically forwarded to Render. For the current adapter, the B2 values belong in the environment of the API service that runs `mini-services/api-service/index.js`. When the API itself is moved into the Worker, the same configuration will be moved to Worker secrets as part of that cutover.

## Environment names

| Name | Purpose | Secret |
|---|---|---|
| `B2_ENDPOINT` | `https://s3.us-east-005.backblazeb2.com` | No |
| `B2_BUCKET` | `bankresaneh-media-test` | No |
| `B2_REGION` | `us-east-005` | No |
| `B2_KEY_ID` | Backblaze application key ID | Yes |
| `B2_APPLICATION_KEY` | Backblaze application key secret | Yes |

Never place either credential in client code, PWA/EXE/APK configuration, logs, screenshots, Git commits or chat messages.

## Adapter behavior

- Uses Backblaze's S3-compatible API and AWS Signature Version 4 signing.
- Stores objects under `media/<category>/<uuid>.<extension>`.
- Keeps the application's existing media API shape and stable `/api/media/<uuid>` URLs.
- Supports upload, metadata lookup, full download, byte-range download, manifest, usage stats and delete.
- Keeps the existing local filesystem adapter as the default when no B2 environment variables are present.
- If any B2 variable is supplied, B2 mode is selected and startup fails closed when required configuration is incomplete; it does not silently fall back to local storage.

## QA safety

Do not configure credentials or switch the QA API to B2 until the adapter tests and a real-bucket smoke test pass. Do not copy or migrate existing archive media yet. First validate upload, HEAD, full GET, range GET, manifest/checksum, delete, quota accounting and recovery against the dedicated test bucket. Keep the existing local/DB media untouched until parity and restore checks pass.
