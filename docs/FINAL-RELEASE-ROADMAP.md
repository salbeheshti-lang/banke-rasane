# BankResaneh — final release and next-stage migration roadmap

Date: 2026-12-29
Product source of truth: `main`
Current release line: `5.4.7`

## Governing decisions

1. `main` is the only canonical product branch. QA is closed; do not recreate QA apps, QA databases, or parallel QA product branches.
2. Finish and publish the current application on its existing Main architecture first: Cloudflare Worker + D1 + existing private Backblaze B2.
3. Prepare the Iran VPS migration in parallel, but perform the actual migration only after the current release is stable and real user records/activity have accumulated.
4. Preserve all data during future migration: users, password/session-related account state as safely migratable, roles, permissions, shows, genres, favorites, activity/history, settings, AI/research usage, publishing configuration/history, media metadata, and the actual media object bytes or stable object references.
5. The first release deliverables are Web, PWA, Windows EXE, and Android APK. All must share the same application/API behavior and one release identity; platform-specific packaging is acceptable.
6. No production database, bucket, secrets, live Bale publishing, or destructive branch operation may be changed without the required explicit approval.
7. No 100GB media cap. Do not retain uncompressed originals in permanent B2 storage; preserve the approved compression policy and do not rewrite existing media without approval.
8. Owner/super-admin account is immutable to all other users. Only the owner can administer other roles; no manager/admin may limit, delete, suspend, demote, or change the owner's permissions/profile/password.

## Current known baseline

- Main Worker deployment and health checks have succeeded on the current Main preview.
- Main D1 latest read-only audit (2026-12-29): 1,310 shows, 37 distinct category labels, 4 active users, 354 active media_objects rows, 418 activity_log rows, and one active super-admin. These are table-specific snapshot counts; reconcile them against B2 object keys and the previous 1,309/325 snapshot before release or migration.
- Main remains on D1; existing private B2 remains the media object store.
- PWA base assets and service worker exist, but real installation, update/cache, and offline behavior still require device testing.
- Electron installer and updater code exist. The current Main baseline had a fresh-install local-SQLite default; PR #372 now contains a Main Worker default fix and expanded smoke checks. The Windows build is not yet executed, so fresh-install and upgrade acceptance remain open.
- Android packaging/build path has not yet been confirmed in Main. PR #373 also does not implement APK packaging or closed-app Web Push; both remain explicit release blockers.
- VPS migration preparation exists in `docs/VPS-FIRST-RELEASE-ARCHITECTURE.md` and `docs/VPS-D1-DEPENDENCY-INVENTORY.md`. These are planning/inventory documents, not a completed migration.

## Track A — finish the current Main release (highest priority)

### A1. Main release integrity and data safety
- [ ] Record the exact Main commit, Worker deployment version, D1 database identity, and active B2 bucket.
- [ ] Run a fresh read-only D1 audit: users/roles, shows, genres, media metadata, activity/history, settings, publishing configuration.
- [ ] Verify owner immutability in every user-management endpoint and permission mutation path.
- [ ] Verify admin/user permission changes, including the approved `manage_settings` grant for `user1`; keep AI model/provider administration owner-only.
- [ ] Verify B2 object inventory and object-to-metadata references without copying or deleting objects.
- [ ] Confirm compressed-media behavior still preserves exact image dimensions and 60-second video output in both normal and super-compressed modes.
- [ ] Keep a recoverable encrypted backup and document its restore procedure. No restore test may overwrite Main.

### A2. Web and Worker API acceptance
- [ ] Run route-level health and authentication checks on Main.
- [ ] Test login/logout/session persistence, owner/admin/viewer permissions, CRUD, search/filter, profile, activity/history.
- [ ] Test reports, PDF and Excel outputs against the approved five-column Excel contract.
- [ ] Test AI assistant, translation, decor research, usage accounting, and provider fallback without exposing secrets.
- [ ] Test social cover/text generation and Bale publishing only in a non-publishing/dry-run mode unless live publishing is explicitly approved.
- [ ] Test video conversion, audio preservation, orientation handling, and media retrieval.
- [ ] Recheck outstanding user-reported issues: old uploaded video format compatibility, Bale hashtag escaping, network import mapping, and profile-avatar save behavior.

### A3. PWA acceptance
- [ ] Verify manifest name, icons, theme colors, and start URL.
- [ ] Install on Android Chrome and desktop Chrome/Edge.
- [ ] Verify login and all API calls use Main Worker/D1.
- [ ] Test service-worker update lifecycle and ensure stale caches do not pin an old UI.
- [ ] Test offline fallback and recovery after reconnect; do not claim offline data/API support unless implemented and tested.
- [ ] Test media upload/view and PDF/Excel downloads on a real mobile device.

### A4. Windows EXE acceptance
- [ ] Fresh install must default to the Main Worker, not a newly seeded local SQLite archive.
- [ ] Preserve an explicit user-selected local mode and any existing local user data.
- [ ] Existing installs with saved server settings must retain their intended origin until deliberately changed.
- [ ] All authenticated Next.js API routes must allow the selected central origin, including Worker mode.
- [ ] Test fresh install, login, CRUD, media, reports, and central settings.
- [ ] Test upgrade from the previous EXE while preserving userData, settings, and session safety.
- [ ] Run the manual Windows Build from the reviewed branch; verify the actual installer, `latest.yml` SHA-512 against the installer bytes, and the actual update path. Publishing a GitHub Release remains a separate owner-approved action.

### A5. Android APK acceptance
- [ ] Confirm the current repository's Android packaging status and choose a maintainable wrapper approach.
- [ ] Use the same Main web UI and Worker API; do not create a second product backend.
- [ ] Configure application ID, display name, icons, splash screen, network/security policy, file/media access, and deep links as needed.
- [ ] Establish a permanent signing key. Keep it outside GitHub and chat; securely back it up for the owner.
- [ ] Build a signed APK and test installation, login, media upload/view, downloads, permissions, and upgrade compatibility.
- [ ] Document the distribution/update mechanism and test it before release.

### A6. One release candidate
- [ ] Build Web/PWA/EXE/APK from one approved Main SHA and version.
- [ ] Verify each artifact's exact path, checksum, version, API origin, and installation/update behavior.
- [ ] Publish only after all required acceptance tests pass.
- [ ] Provide exact verified artifact links; never use guessed or stale links.

## Track B — VPS migration preparation (parallel, non-blocking)

- [ ] Keep the VPS architecture and D1 dependency inventory current.
- [ ] Map every central API route to its data operations, permission gates, response contract, and side effects.
- [ ] Design a backend-neutral repository/service boundary and PostgreSQL implementation without changing Main's live behavior.
- [ ] Define versioned PostgreSQL schema migrations and a deterministic, idempotent D1 export/import.
- [ ] Define reconciliation for stable IDs, row counts, relationships, timestamps, JSON/BLOB values, and checksums.
- [ ] Plan secret transfer, domain/TLS, firewall, backups, restore tests, monitoring, and rollback.
- [ ] Keep B2 as the initial media object store unless a separate storage-capacity decision is approved.
- [ ] Do not buy a VPS or change DNS until the owner approves the selected plan and budget.

## Track C — later migration after real use

1. Freeze a migration snapshot while the current Main application continues serving users.
2. Take encrypted D1 and B2 inventories/backups; verify restore paths.
3. Provision the approved Iran VPS and deploy PostgreSQL/API in a private network.
4. Import a copy and run parity, security, load, and restore tests without touching production.
5. Run a final delta export during an approved short write-freeze window.
6. Reconcile all data and media references; test login, permissions, CRUD, reports, AI, and media.
7. Switch the canonical origin for Web/PWA/EXE/APK together.
8. Keep the old Worker/D1 and B2 source intact throughout the rollback window.
9. Decommission or archive old resources only after explicit approval and a successful rollback-window review.

## Work rules and completion evidence

- Every task must identify: target branch, environment/resource, acceptance test, and rollback plan.
- Product changes are made against Main through reviewable PRs; no new QA product branch/app.
- No PR is merged merely to close it. Review unique commits and conflicts first.
- No data transfer is accepted based on row counts alone; use stable IDs, relationships, and checksums.
- A task is complete only when its code change, automated test, live/device test (where relevant), and evidence are recorded.
- Do not claim APK, PWA, EXE, updateability, migration, or release readiness based only on source-code presence.

## Current immediate execution order

1. Fix and test fresh EXE Main Worker default and Worker API allow-list behavior.
2. Run focused central-server/Electron tests and CI; review before merging.
3. Execute Main read-only data, role, and B2 inventory audits.
4. Run Web/API acceptance tests and close the remaining product defects.
5. Perform real PWA installation/update tests.
6. Implement and test Android packaging/signing/update path.
7. Build all outputs from one release SHA and publish only after acceptance.
8. Continue VPS repository/data-layer preparation in parallel; actual cutover is later.
