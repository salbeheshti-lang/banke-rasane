# Main login-flow load test

This controlled test exercises the real central D1 login flow on the Main Worker. It is separate from deployment and database migration workflows.

## What it exercises

Each virtual user performs the same sequence as the application:

1. \`POST /api/central/v1/auth/challenge\`
2. Derive the password proof using the challenge's advertised KDF (scrypt or supported SHA-256 legacy schemes).
3. \`POST /api/central/v1/auth/login\`
4. \`GET /api/central/v1/auth/me\` using the newly issued bearer token.

The test reports challenge, login, and session-validation HTTP statuses, total latency, P95 latency, and failures. It never prints passwords, derived keys, or session tokens.

## Safety limits

- Dry-run is the default and sends zero HTTP requests.
- Execution requires \`--execute --confirm-main\` and the exact environment confirmation value below.
- The target is pinned to the verified Main Worker origin. QA and all other hosts are rejected.
- Only dedicated accounts whose usernames begin with \`loadtest-\` are accepted.
- Accounts must be ordinary \`viewer\` accounts; elevated roles are rejected after login.
- Maximum simultaneous users per stage is 8. The server allows at most 10 active challenges per source IP; the test does not bypass or disable this protection.
- Default stages are 1, 2, 4, and 8 users (15 login flows total). Stop conditions include any 401/403/429, any 5xx, any network error, or unexpected non-200 response.
- Successful logins create normal sessions and update \`last_seen\`; no user records, roles, passwords, or permissions are changed. Sessions expire according to the normal 7-day session TTL.
- Do not use real manager/admin accounts or real user credentials.

## Offline tests and dry-run

\`\`\`sh
bun run test:load-test-main:login
bun run load:test:main:login --dry-run
\`\`\`

## Prepare dedicated test accounts

Create up to eight temporary \`viewer\` accounts in Main with unique usernames such as \`loadtest-01\` through \`loadtest-08\`. Give each a separate strong test password. Do not reuse real users' credentials. Remove the accounts through the normal user-management screen after testing.

## Controlled Main execution

Only run when Main is healthy and the D1 budget is available.

PowerShell:

\`\`\`powershell
$env:BANKRESANEH_LOGIN_LOAD_TEST_ACCOUNTS = '[{"username":"loadtest-01","password":"<test-password-01>"},{"username":"loadtest-02","password":"<test-password-02>"}]'
$env:BANKRESANEH_LOGIN_LOAD_TEST_CONFIRM_MAIN = "I_ACCEPT_MAIN_LOGIN_LOAD_TEST"

bun run load:test:main:login --execute --confirm-main --stages 1,2

Remove-Item Env:BANKRESANEH_LOGIN_LOAD_TEST_ACCOUNTS
Remove-Item Env:BANKRESANEH_LOGIN_LOAD_TEST_CONFIRM_MAIN
\`\`\`

Use \`--stages 1,2,4,8\` only when eight dedicated viewer accounts are supplied. Do not run during a D1 quota incident or while Main is degraded. The runner halts on the first unexpected response.
