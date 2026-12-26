# Media-compression preview setup

## Isolated resources

- Branch: `feat/media-compression-qa-preview-2026-12-26`
- Worker: `bankresaneh-media-compression-preview`
- Preview URL: `https://bankresaneh-media-compression-preview.ginx11x5frrby9mvb.workers.dev`
- D1: `bankresaneh-media-preview-20261226` (`8dc95fd4-c0aa-4954-96a3-c51ca698e75f`, EU jurisdiction)
- Backblaze bucket: `bankresaneh-media-compression-preview`, region `us-east-005`

The D1 database is newly created and empty. No QA/Main rows, user accounts, or B2 objects are copied. The deployment workflow applies schema migrations and seeds one isolated `preview-manager` account.

## Backblaze setup

The dedicated B2 bucket must be private and use an application key restricted to that bucket with `readFiles`, `writeFiles`, `deleteFiles`, and `listFiles` capabilities. Do not grant `listBuckets` unless the provider flow requires it, and do not use the account master key.

A separate bucket isolates objects, but it does not create a separate daily cap if it belongs to the same Backblaze account. Keep the first upload/read test small and monitor the account-level Class B transaction cap.

## GitHub Actions environment and secrets

Create or use the GitHub Actions Environment named exactly `media-compression-preview` under **Settings → Environments**. Add these four environment secrets there:

- `B2_PREVIEW_KEY_ID`: the new bucket-scoped B2 key ID.
- `B2_PREVIEW_APPLICATION_KEY`: the matching application key.
- `BANKRESANEH_PREVIEW_AUTH_PEPPER`: a new, dedicated 64-character hexadecimal secret. Do not reuse Main or QA authentication secrets.
- `PREVIEW_MANAGER_PASSWORD`: a new password of at least 12 characters for the isolated preview manager account.

The deployment job explicitly declares `environment: media-compression-preview`. It maps these environment secrets to the runtime names expected by the Worker deployment. The existing `CLOUDFLARE_API_TOKEN` repository secret is also required and remains unchanged; it needs permission to deploy Workers and manage the dedicated D1 database.

Do not put the new B2 credentials or authentication secrets in the existing generic Production/QA secret slots. Do not send secret values through chat or commit them to the repository.

## Deployment gate

Ordinary pushes to the feature branch do not deploy. Deployment requires a manual `workflow_dispatch` or a commit message containing `[deploy-media-preview]`. The workflow verifies the exact Worker, D1 ID, and bucket name before applying migrations or deploying.

Login username: `preview-manager`. Its password is the `PREVIEW_MANAGER_PASSWORD` Environment secret. The seed script creates this account only if it does not already exist, so later deployments do not reset a changed password.

## Safety boundary

The workflow targets only the dedicated `media-preview` Wrangler environment. It does not deploy to the existing QA or Main Workers, does not migrate their D1 data, and does not read, rewrite, or delete their B2 objects.
