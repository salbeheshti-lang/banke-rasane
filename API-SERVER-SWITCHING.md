# API server switching

## Cloudflare Main mode (hosted PWA/web)

The Main Cloudflare Worker is the default production API host. It authenticates against D1 and stores structured application data in D1; media is stored in Backblaze B2. The Main Worker must not set `BANKRESANEH_API_BASE` to a Render service. Its API catch-all fails closed rather than forwarding an unimplemented route to Render.

A legacy `server_url` left in browser storage by an older build is ignored on the hosted Worker. Only an explicit server URL saved from the in-app server settings can override the Worker. This prevents a stale Render URL from silently taking archive reads/writes away from D1/B2.

To switch to a future self-hosted VPS, the VPS origin must first be added to the Worker allowlist; arbitrary origins are not accepted as server-side proxy targets. Clearing the selected URL returns the client to the Cloudflare D1/B2 service.

## Local and desktop server switching

The client stores the selected API origin in `server_url`. Direct Bun API requests and authenticated Next.js route handlers use the same selected origin in local/desktop mode.

## Central server mode (desktop EXE) — multi-system shared archive

The desktop build ships with a built-in "connect to central server" patch. Every desktop installation can be pointed at ONE shared Bun API server so all changes made by administrators are visible on every machine (the requirement for running the EXE on several systems in parallel).

### How to connect a machine

1. Open the native menu **ویندوز ← اتصال به سرور مرکزی…** — a small settings window opens (works even before signing in).
2. Enter the central API origin — the HTTPS root of the deployed API, e.g. `https://api.example.com` (no `/api` path). Plain HTTP is accepted only for loopback addresses.
3. **تست اتصال** performs a server-to-server health check from the Electron main process (`GET /api/health`) and reports the archive's show count.
4. **ذخیره و فعال‌سازی** does three things:
   - the Electron main process persists the origin to `<userData>/central-server.json`, and
   - pushes it into the running app window's `server_url` (invalidating the previous backend's session token), so archive browsing uses the central server from the next page load.
5. Close and reopen the app once. On the next start the main process adds the saved origin to `BANKRESANEH_ALLOWED_API_ORIGINS` for the local Next.js server, so the authenticated Next.js routes (translate, export-PDF, import-image, publish-social, report settings) authorize against the same central backend.

To return a machine to its standalone local archive, press **بازگشت به حالت محلی**, save, and restart. The local database in `%APPDATA%/BankResaneh/db` is never deleted — switching back and forth is non-destructive.

### Behavior details

- **Self-healing on every launch:** the preload script (electron/preload.js) repairs `server_url` from the persisted central-server selection BEFORE any page script runs — fixing a cleared browser profile, and reverting a stale `server_url` after the machine is switched back to local mode. Changing the server invalidates the previous session's token by design.
- **Native, always-available settings window:** the connection is configured from a native Electron window (available before login), so the machine can be pointed at the central archive even when the web app cannot authenticate yet.
- **Offline resilience:** the local Bun API on `127.0.0.1:3002` keeps running in central mode as a fallback; if the central server is unreachable at launch, the app still starts and shows a non-blocking warning. The native settings window remains available so an admin can switch back.
- **Update-safe:** the selection lives in `<userData>/central-server.json`, which NSIS updates never touch.

### Central server prerequisites (one-time, on the VPS)

Deploy the Bun API service per `mini-services/api-service/DEPLOYMENT.md`, specifically:

- `BANKRESANEH_HOST=0.0.0.0` behind an HTTPS reverse proxy (Caddy/nginx) with a valid certificate — the desktop client rejects plain-HTTP non-loopback origins.
- `CORS_ORIGINS` must include the desktop renderer origin `http://127.0.0.1:3000` (loopback is allowed by default by the API's CORS rules) plus the origins of any hosted web frontends.
- `BANKRESANEH_ADMIN_PASSWORD` set at first boot; persistent `DB_PATH` on a backed-up volume.
- `BANKRESANEH_TRUSTED_PROXIES` if the API sits behind a reverse proxy (see below).

Each desktop machine then only needs the one-time connect flow above — no reinstall, no new build.

### Free temporary host on a Windows PC (no domain or router port forwarding)

For a preview/test central server, the always-on Windows PC can host the API locally and expose it through a Cloudflare Quick Tunnel:

1. On the host PC, open the BankResaneh EXE once so its local API is running on `http://127.0.0.1:3002`.
2. Install/run `cloudflared` on that same PC and start a temporary tunnel in PowerShell:

   ```powershell
   cloudflared tunnel --url http://127.0.0.1:3002
   ```

3. Cloudflare prints a temporary `https://<random-name>.trycloudflare.com` URL. Copy only that HTTPS origin (without `/api`) into **ویندوز ← اتصال به سرور مرکزی…** on each client PC and press **تست اتصال**.
4. On the host PC, select `D:\BankResaneh-Storage` in the same settings window. The connected clients will use the host's media directory.
5. Keep the host PC and the tunnel process running. The URL changes when the Quick Tunnel is restarted, so update the clients if it changes.

This temporary method is free, needs no paid domain and does not open a modem/router port. It is intended for testing: the URL is temporary and the service is unavailable whenever the host PC, API or tunnel is offline. A stable named tunnel requires a domain configured in Cloudflare.

## Local/legacy Node host configuration

These variables apply to local/desktop or explicitly self-hosted Node deployments, not the Main Cloudflare Worker:
- `BANKRESANEH_API_BASE`: the default Bun API origin for local/legacy mode.
- `BANKRESANEH_ALLOWED_API_ORIGINS`: comma-separated additional API origins that users may select.

Production custom origins must use HTTPS. Plain HTTP is accepted only for loopback addresses used by local/Electron deployments. An origin not in the allowlist is rejected before the Next.js host makes an outbound request; do not disable this validation.

Example:

```env
BANKRESANEH_API_BASE=https://api.example.com
BANKRESANEH_ALLOWED_API_ORIGINS=https://api.example.com,https://api-backup.example.com
```

## Bun API host configuration

- Configure the API's CORS allowlist to include the frontend origins that call it.
- Use a persistent writable data directory and database volume.
- The API stores report defaults, report logo bytes, and translation rate-limit buckets in its data directory/database. Electron sets `BANKRESANEH_DATA_DIR` to its user-data directory automatically.
- Keep HTTPS enabled and do not expose the internal readiness endpoint without its startup token.

## What follows the selected API

- Authentication and permission checks for Next.js routes.
- Report defaults and logo storage.
- Persistent translation rate limiting.
- Direct show, user, genre, image, and attachment API operations.

Next.js-only integrations such as external image lookup, social publishing, and PDF rendering execute on the frontend host, but authorize the session against the selected API. Keep those provider credentials on the frontend host; do not send them to the browser.


## Trusted reverse proxies and login lockout

The login brute-force limiter derives the peer address from Bun's TCP connection metadata. It ignores `X-Forwarded-For`, `X-Real-IP`, and `CF-Connecting-IP` unless the direct peer is explicitly trusted.

If the API is behind a reverse proxy, set `BANKRESANEH_TRUSTED_PROXIES` on the API process to a comma-separated list of the proxy's exact source IP addresses. Do not add end-user addresses or broad/unverified ranges. The API accepts forwarded client-IP headers only when the TCP peer matches one of these configured addresses. With no configured trusted proxies, forwarding headers are ignored.

Example for a private proxy with a stable address:

```env
BANKRESANEH_TRUSTED_PROXIES=10.0.0.10,10.0.0.11
```

Keep this list synchronized with the actual network path. If a hosting provider uses changing proxy addresses, configure a stable private ingress or a maintained trusted-proxy integration rather than trusting arbitrary forwarded headers.


## Local media storage and 100 GiB quota

The Windows API service now stores newly imported programme images, transcoded MP4 clips, and genre PDF/Excel/CSV attachments in a filesystem media store rather than growing SQLite with large binary payloads.

- Default Windows root: `D:\BankResaneh-Storage`.
- Change it from **Windows → اتصال به سرور مرکزی… → انتخاب پوشه → ذخیره مسیر**. The chosen absolute path is persisted in `central-server.json` and applied after restarting the EXE.
- This setting controls the API service running on **this computer**. Configure it on the computer that hosts the central API; connected client computers use the media directory on that central host, not their own local folders.
- For unattended API deployments, override before starting the API process with `BANKRESANEH_STORAGE_ROOT`.
- Categories: `images`, `videos`, `pdf`, `documents`, `backups`, and `temp`.
- The hard application quota is 100 GiB across all categories, including temporary files and backups. Per-file limits, MIME allow-lists, atomic temp-write/rename, symlink/path-escape checks, and an inter-process quota lock are enforced.
- The API reports current usage at `GET /api/media/storage`, creates a consistent SQLite snapshot at `POST /api/media/backup-database`, and exposes a manager-only SHA-256 manifest at `GET /api/media/manifest`.
- Stored media references are relative IDs such as `/api/media/{uuid}`; clients resolve them against the currently selected API origin. This keeps references stable when the central API host changes.
- Render Free storage is ephemeral and is not an acceptable permanent media destination. Use the Windows host or a VPS with a persistent volume for central media.

### Safe server migration

1. Stop writes or put the archive in a maintenance window.
2. Take a consistent SQLite backup and copy the complete media root, preserving category folders and UUID filenames.
3. Start the target API with `BANKRESANEH_STORAGE_ROOT` pointing to the copied directory.
4. Compare the source and target `/api/media/manifest` entries by ID, size, category and SHA-256. Do not switch clients if any entry is missing or differs.
5. Keep the original DB and media directory untouched until two-client read/write, video playback, image display, and rollback tests pass.

The manifest is a verification aid, not an automatic migration command. No Render data is moved or deleted by changing the client API origin.
