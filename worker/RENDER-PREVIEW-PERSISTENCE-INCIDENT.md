# Render Preview persistence incident — 2026-11-30

## Confirmed observations

Render workspace: Samane's workspace.
Services:
- API: `bankresaneh-preview-api` (`srv-dc17bcff3r2c73bsbg30`), Free web service, branch `fix/preview-mobile-menu-auth-archive-2026-11-27`.
- Web: `bankresaneh-preview-web` (`srv-dc4kegc9v7es73faps8g`), Free web service, same branch.

The API's service details show plan `free`, one instance, Docker runtime and no configured disk details. A Render service-event query from 2026-11-22 through 2026-11-30 returned no disk-created, disk-updated, disk-deleted or disk-snapshot-restored events.

The API source selects its SQLite path as:
- `resolve(process.env.DB_PATH)` when DB_PATH exists;
- otherwise `resolve(import.meta.dir, 'bankresaneh.sqlite')`.

The application also derives report settings, organization logo and suggestions settings from `BANKRESANEH_DATA_DIR`, falling back to the directory adjacent to DB_PATH.

Render application logs show repeated fresh-database initialization on distinct API instances:
- 2026-11-30 02:34:02–02:34:06 UTC, instance `srv-dc17bcff3r2c73bsbg30-g42sv`: migrations added multiple columns; default admin was created; baseline seed inserted 1302 shows.
- 2026-11-30 02:35:46–02:35:50 UTC, instance `srv-dc17bcff3r2c73bsbg30-h9ndv`: same migrations; default admin created again; baseline seed inserted 1302 shows.
- Additional instances later on 2026-11-30 repeat the same fresh-start pattern.

This is strong evidence that the SQLite file and adjacent settings are not surviving instance replacement/deploys. The logs do not prove that every individual 401 was caused by this, but session loss is a direct consequence when the database is recreated.

## Important limit

The Render service details available through the current read-only inspection do not expose the configured environment-variable names/values. Therefore we have not verified whether `DB_PATH` or `BANKRESANEH_DATA_DIR` is set. Do not write, replace or print secrets while diagnosing.

The web service logs currently available did not contain HTTP request-level 401/403 records. The API request logs also did not provide a route-level trace linking a PDF request to a specific 401. The exact failing PDF hop remains unproven.

## Safe remediation decision

Do not deploy a code-only change that merely points SQLite at `/var/data`: this API service is on the Free plan and has no persistent disk configured. Do not create/attach paid infrastructure without the user's explicit cost approval.

Two safe persistence paths remain:
1. Keep SQLite and move the API to a Render plan with a persistent disk; set both `DB_PATH` and `BANKRESANEH_DATA_DIR` under the mounted disk, then perform a verified snapshot/export before switching.
2. Keep the no-paid Preview constraint and complete the D1-compatible API replacement, including scrypt-compatible authentication, session persistence, report settings/logo persistence, archive writes, images, and all route contracts. The legacy Worker is not parity-compatible and must not be deployed.

Before either path, obtain a verified export of the currently available Preview database and media/settings. Never treat the 1302-row JSON seed as a substitute for user accounts, edits, report settings, logos or uploaded media.

## Next verification required

- Read the API service's environment-variable key names without revealing values, if the Render integration exposes a safe read-only operation.
- Add a non-secret startup diagnostic that logs only whether DB_PATH and BANKRESANEH_DATA_DIR are set and whether the resolved DB path is on a mounted persistent location.
- Add an explicit request correlation ID and structured route-level status logs for `/api/settings/report`, `/api/settings/logo`, and the frontend PDF export request; never log tokens, cookies, passwords or PDF content.
- Reproduce the PDF request with a fresh authorized Preview session and record which exact request returns 401.
- Only then implement and test the fix on Preview branch. No service configuration, secrets, database or production resources were changed during this investigation.

## Additional verification — free-tier filesystem behavior

Further Render log inspection on 2026-11-30 found two more fresh API starts:
- 07:10:25–07:10:29 UTC, instance `srv-dc17bcff3r2c73bsbg30-2cn4n`: created the default admin and imported 1302 baseline shows.
- 08:03:59–08:04:03 UTC, instance `srv-dc17bcff3r2c73bsbg30-khbz4`: repeated the same fresh-database initialization and 1302-show import.

No matching deploy or explicit server-failure/restart event was returned for those two windows. The precise trigger for each replacement is therefore unknown. However, the behavior is consistent with the documented Free-service lifecycle and confirms that this local SQLite database is not a durable store.

Render's current official documentation states that Free web services spin down after 15 minutes without inbound traffic; filesystem changes are lost on spin-down, restart, or redeploy; Free web services cannot attach persistent disks; and Free Render Postgres expires 30 days after creation. Sources:
- https://render.com/docs/free
- https://render.com/docs/disks

Consequently, a code-only change to the SQLite path cannot make this Free service persistent. The Preview needs an external durable datastore or a different persistence-capable host. A paid Render disk is explicitly out of scope unless the user changes the no-cost requirement.
