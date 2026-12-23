# Cloudflare deployment

BankResaneh's hosted Web/PWA application uses one Cloudflare Worker as its API
and authentication host. Structured records, users, sessions, permissions,
settings and audit history live in the environment's Cloudflare D1 database.
Images, report logos and other binary media live in the matching private
Backblaze B2 bucket.

## Environment separation

- Main Worker: `bankresaneh-visual-preview` → Main D1
  `bankresaneh-central` + private B2 bucket `bankresaneh-media-prod`.
- QA Worker: `bankresaneh-visual-preview-qa` → QA D1
  `bankresaneh-central-qa` + test B2 bucket `bankresaneh-media-test`.

Never point a QA Worker at Main D1/B2 or a Main Worker at QA resources.
Keep each environment's encryption, authentication, social and provider secrets
separate and configured in its own Cloudflare Worker environment.

## API routing policy

- Hosted Worker requests use same-origin `/api/central/v1/*` route handlers.
- Those handlers authenticate against the bound D1 database and store media in
  the environment's B2 bucket.
- Unknown or legacy API paths return HTTP 503 on Cloudflare. They must never be
  forwarded to Render or another default remote service.
- A stale `BANKRESANEH_API_BASE` dashboard binding is ignored by Worker auth
  routing. Render origins are rejected even if present in an old allowlist.
- Do not configure `BANKRESANEH_API_BASE` on Main or QA Workers.
- A future self-hosted VPS may be enabled only through an explicit HTTPS origin
  in `BANKRESANEH_ALLOWED_API_ORIGINS` and an explicit in-app server selection.
  This is optional and is not part of the current Cloudflare architecture.

Local Node/Electron development keeps its local API service on
`127.0.0.1:3002`; this local mode is separate from the hosted Worker.

## Local validation

```sh
bun install
bun run cloudflare:build
bun run cloudflare:preview
bun run test:cloudflare-central-routing
```

Deploy only after the local Worker preview, automated checks, live QA tests and
the required backup/media gates pass. Main deployment remains a separate,
explicitly approved operation.

## Required Worker bindings and secrets

Each environment needs:
- D1 binding: `BANKRESANEH_DB`.
- Backblaze settings: `B2_BUCKET`, `B2_REGION`, `B2_ENDPOINT`.
- Private B2 credentials and the required auth, encryption, social and
  provider secrets as Worker secrets.
- Workers AI binding: `AI` where used.
- Static assets binding: `ASSETS`.

Do not commit secret values or print them in CI logs.

## Deployment verification

Verify the selected environment's D1 health, database identity, schema and
application-table count; verify B2 object existence and SHA-256; then test
login, roles/permissions, CRUD, media upload/download, translation, AI
analysis/research, PDF/Excel, social publishing, and cross-device consistency.
A successful adapter build alone is not proof of production readiness.
