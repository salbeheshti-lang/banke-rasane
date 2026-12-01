# Preview D1 authentication bridge

## Why this bridge exists

The current API stores passwords as self-describing scrypt hashes. The active configuration uses scrypt N=131072, r=8, p=1, a 32-byte key, and a 256 MiB max-memory setting. A single verification needs roughly 128 MiB of working memory before runtime overhead. Cloudflare Workers have a 128 MiB memory ceiling, so running this verifier inside a Worker is not a safe design.

Do not downgrade existing hashes to PBKDF2, reset passwords, or force password changes to make the D1 migration work.

## Intended Preview-only flow

1. D1 stores the existing `users.password_hash`, active/role/permission fields, and all session rows.
2. The Worker looks up the user in D1, enforces the persistent D1 login rate limit, and rejects inactive users.
3. The Worker sends the submitted password and the stored hash to the current Bun API over HTTPS using the `/api/internal/verify-password` endpoint.
4. The Bun API verifies the hash using the same `verifyPassword` implementation used by desktop/Render today. It returns only `{ valid: true|false }`; it does not create sessions, reveal hashes, mutate accounts, or return user data.
5. The Worker creates and manages the opaque session in D1 only after a successful verification. All protected routes continue to read the D1 session and permissions.

The Bun endpoint is stateless and does not rely on its local SQLite database. It is disabled unless `BANKRESANEH_PASSWORD_VERIFY_SECRET` is configured as a 64-character hexadecimal secret. The Worker must send that secret in `X-BankResaneh-Internal-Key`. A wrong key returns 404; an unconfigured endpoint returns 503. Responses are marked `Cache-Control: no-store`.

## Secret configuration — not yet performed

Before enabling this flow on Preview only:
- Configure a newly generated 32-byte random hexadecimal value as the Render Preview API environment variable `BANKRESANEH_PASSWORD_VERIFY_SECRET`.
- Configure the exact same value as a Cloudflare Worker secret for the future Preview API Worker.
- Never put the secret in source control, plain-text Worker variables, logs, or chat.
- Verify that the Render service is the Preview API service, not Production, before setting it.

No secret has been created or configured as part of this change. The endpoint remains disabled until that separate configuration is performed.

## Test coverage

`scripts/test-password-verifier-endpoint.mjs` starts an isolated Bun API with a temporary SQLite database and an ephemeral secret. It verifies:
- a current N=131072 scrypt hash succeeds;
- an incorrect password fails;
- an incorrect internal key is rejected without revealing verifier behavior;
- responses are not cacheable; and
- verification never creates a session.

This bridge is only one part of authentication parity. The Worker must still implement D1 sessions, atomic lockout/rate limits, account status, all permission rules, profile/password change behavior, and full API parity before any Preview API cutover.
