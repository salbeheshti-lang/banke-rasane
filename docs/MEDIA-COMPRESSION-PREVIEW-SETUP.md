# Media-compression preview setup

## Isolated resources

- Branch: `feat/media-compression-qa-preview-2026-12-26`
- Worker: `bankresaneh-media-compression-preview`
- Preview URL: `https://bankresaneh-media-compression-preview.ginx11x5frrby9mvb.workers.dev`
- D1: `bankresaneh-media-preview-20261226` (`8dc95fd4-c0aa-4954-96a3-c51ca698e75f`, EU jurisdiction)
- Expected Backblaze bucket: `bankresaneh-media-compression-preview`, region `us-east-005`

The D1 database is newly created and empty. No QA/Main rows, user accounts, or B2 objects are copied. The deployment workflow applies schema migrations and seeds one isolated `preview-manager` account.

## Backblaze setup required before deployment

Create a new B2 bucket named `bankresaneh-media-compression-preview` in `us-east-005`. Do not reuse `bankresaneh-media-test` or `bankresaneh-media-prod`.

Create an application key restricted to that bucket with `readFiles`, `writeFiles`, `deleteFiles`, and `listFiles` capabilities. Do not grant `listBuckets` unless your Backblaze key setup requires it, and do not use the account master key.

A separate bucket isolates objects, but it does not create a separate daily cap if it belongs to the same Backblaze account. Keep the first upload/read test small and monitor the account-level Class B transaction cap.

## GitHub Actions repository secrets

Add these secrets in the repository's **Settings → Secrets and variables → Actions**:

- `B2_KEY_ID`: the new bucket-scoped B2 key ID.
- `B2_APPLICATION_KEY`: the matching application key.
- `BANKRESANEH_AUTH_PEPPER`: a new, dedicated 64-character hexadecimal secret (generate with `openssl rand -hex 32`). Do not reuse Main or QA authentication secrets.
- `PREVIEW_MANAGER_PASSWORD`: a new password of at least 12 characters for the isolated preview manager account.

`CLOUDFLARE_API_TOKEN` is also required and is expected to already exist for the repository's Cloudflare deployment workflows. It needs permission to deploy Workers and manage the dedicated D1 database.

## Deployment gate

The deployment workflow is deliberately gated. Ordinary pushes to the feature branch do not deploy. Once the bucket exists and all four secrets above are configured, a commit whose message contains `[deploy-media-preview]` will run the isolated deployment workflow. The workflow verifies the exact Worker, D1 ID, and bucket name before applying migrations or deploying.

Login username: `preview-manager`. Its password is the `PREVIEW_MANAGER_PASSWORD` Actions secret. The seed script creates this account only if it does not already exist, so later deployments do not reset a changed password.

## Safety boundary

The workflow targets only the dedicated `media-preview` Wrangler environment. It does not deploy to the existing QA or Main Workers, does not migrate their D1 data, and does not read, rewrite, or delete their B2 objects.
