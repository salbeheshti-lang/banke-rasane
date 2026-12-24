# Main read-only load test

This harness prepares a controlled concurrency test for the Main Cloudflare Worker. It is intentionally separate from deployment and database migration workflows.

## Safety guarantees

- Dry-run is the default. Without `--execute`, the runner prints a plan and sends **zero** HTTP requests.
- Execution requires `--confirm-main`, the explicit confirmation environment value, and a bearer token. The origin is pinned in code; any environment override must match it exactly.
- The runner is pinned to the verified Main Worker origin `https://bankresaneh-visual-preview.ginx11x5frrby9mvb.workers.dev`; QA-looking hostnames and any other origin are rejected.
- The only request is a read-only archive listing:
  `GET /api/central/v1/shows?page=1&limit=10`.
- No login, write, update, delete, upload, publish, report export, or health endpoint is invoked. The health endpoint is deliberately excluded because it performs full-table counts.
- One request per virtual user is the default. Default stages are only 25, 50 and 100 users (175 total requests).
- The runner stops before the next stage when it sees 401/403/429, any 5xx response, an error rate of 5% or more (after at least 10 requests), or P95 latency of 8 seconds or more (after at least 10 requests).
- It does not change Worker settings, D1 data, B2 objects, or deploy anything.

## CI / local safety tests

```sh
bun run test:load-test-runner
```

These tests are offline and never call Main.

## Dry-run

The Main origin is pinned in the runner. No URL variables are needed.

PowerShell:

```powershell
bun run load:test:main --dry-run
```

The dry-run prints the endpoint, stages and maximum request count. It does not require or use a token.

## Controlled execution (only after D1 quota is available)

First confirm that the daily D1 read budget has reset and that the application is healthy. The Main Worker origin is pinned in the runner; do not override it. Use a short-lived token for a dedicated account with permission to view the archive; never put the token in source control or command-line arguments.

PowerShell:

```powershell
$env:BANKRESANEH_LOAD_TEST_TOKEN = "<short-lived-bearer-token>"
$env:BANKRESANEH_LOAD_TEST_CONFIRM_MAIN = "I_ACCEPT_READ_ONLY_MAIN_LOAD"

bun run load:test:main --execute --confirm-main --stages 25,50,100
```

The token is read only from the process environment and is never printed. Clear it after the run:

```powershell
Remove-Item Env:BANKRESANEH_LOAD_TEST_TOKEN
Remove-Item Env:BANKRESANEH_LOAD_TEST_CONFIRM_MAIN
```

Do not jump directly to 250–1000 users. Review the D1 rows-read delta, Worker errors and latency after each successful run, then explicitly choose the next stage. Larger stages can be supplied with `--stages 25,50,100,250,500,750,1000`, but should only be used after the low stages demonstrate adequate D1 headroom. The hard ceiling is 1,000 virtual users, 5 requests per user, and 5,000 total requests across the entire run. The runner rejects plans above the total-request ceiling.

## Metrics and interpretation

Each stage prints one JSON record with:
- virtual user count and request count;
- successful/failed requests and status counts;
- average latency, P95, P99 and maximum latency;
- stop reason, if a circuit-breaker threshold was reached.

This is a concurrency burst against one read-only route, not a full production workload or a claim that the system supports that many sustained active users. A later phase should add separately approved scenarios for login, dashboard, reports, media and writes, using isolated test data and a known D1 budget. Never add write scenarios to this runner.

## Static D1 query review before live testing

- The Main shows-list query orders by the latest create event in `activity_log`. The D1 migration test checks that its query plan uses `idx_activity_log_show_creation`; this is the route selected for the initial low-volume read-only test.
- Both central health routes contain `COUNT(*)` queries over application tables. They are intentionally excluded from load testing because they can scan large tables and distort the baseline.
- The activity route already avoids a full-history `COUNT(*)` and limits its action-filter sample to the newest 1,000 indexed events.
- Analytics/report aggregation reads activity events over a requested time window. It is not part of the first test stage; include it only in a later, separately budgeted scenario after D1 usage has been measured.

Do not change production SQL based only on static inspection. Compare actual D1 rows-read deltas and query metrics after the first low-volume run before deciding which query needs optimization.

## Current restriction

Cloudflare D1 Main previously returned the Free daily read-limit error. Do not execute this runner until the quota has reset and a fresh, low-impact health check has confirmed service recovery. This repository change itself does not contact Main.
