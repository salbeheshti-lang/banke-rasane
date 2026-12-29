# Unified update center and cross-platform notifications

Date: 2026-12-29
Applies to: Web, PWA, Windows EXE, Android APK
Canonical source: `main`

## User-facing requirement

When a new BankResaneh version is published, the user should be able to:
1. See an in-app notice without having to search settings.
2. Open a dedicated “به‌روزرسانی‌ها” section showing installed version, latest version, release date, change notes, release history, and available platform downloads.
3. Receive an operating-system notification where the platform supports it and the user has granted permission.
4. Choose when to download/install/reload; never lose unsaved work or be forcibly interrupted.

## One release source

- GitHub Releases is the public release/history source for the initial Main-first release.
- The app's current version is embedded from `package.json` at build time.
- `GET /api/updates` returns the current build version, latest stable release, release notes, publication date, and only direct EXE/APK assets.
- Draft and prerelease releases are not offered as stable updates.
- The update feed is best-effort: if GitHub is unavailable, the application continues normally and shows that update information could not be refreshed.
- Release notes must be Persian-first, explicit, and accurate. No release should be published without notes and platform artifact checksums.

## Platform behavior

### Web
- The release history is visible in the in-app update center.
- A new deployment is obtained by reloading the canonical Main origin.
- A new build must not be announced before the Worker deployment is ready.

### PWA
- The service worker checks for new code; the app displays an in-app banner when the controller changes.
- OS notifications are shown only after the user explicitly grants browser notification permission and enables the in-app notification switch; the user can disable them again from the update center.
- Notification clicks return to the application/update center.
- The current implementation checks while the PWA is open/active. It does NOT promise notification delivery while the PWA/browser is closed.
- Background notifications require a complete Web Push implementation: Push API subscription, VAPID public/private keys stored as secrets, D1 subscription records with account/device ownership, authenticated subscribe/unsubscribe endpoints, a release-triggered sender, expired-subscription cleanup, and real Android/desktop browser tests.

### Windows EXE
- `electron-updater` remains the installation/update mechanism.
- Native Windows notifications are emitted when an update is available and when its download completes.
- The app menu and update center can manually trigger a check.
- `latest.yml`, installer filename, version, SHA-512, and GitHub Release assets must match exactly.
- Download is user-controlled; install/restart is offered after download. Test in-place upgrade and preservation of userData.

### Android APK
- No Android packaging path was present in the Main repository inventory at the time of this document.
- Do not claim APK update support until the wrapper/build and signing path are implemented and tested.
- Direct APK updates must be signed with the same permanent private key and installed through Android's user-confirmed package installer (unless a trusted store/managed distribution is selected).
- Background OS notifications require a completed native push path (e.g. Firebase Cloud Messaging) or a verified Trusted Web Activity/Web Push design.
- Keep the in-app update center and release notes available even if native push is unavailable.

## Current implementation in the active feature branch

- `src/app/api/updates/route.ts`: public release feed backed by GitHub Releases.
- `src/components/updates/UpdatesView.tsx`: in-app update center, release history, manual check, notification-permission action, and platform asset links.
- `src/components/updates/UpdateMonitor.tsx`: periodic foreground checks, once-per-release in-app notice, permission-gated PWA OS notification, and service-worker update notice.
- `public/sw.js`: notification-click navigation back to the application.
- `electron/main.js`: native desktop notifications for available/downloaded updates.
- `electron/preload.js`: narrow IPC bridge for manual update checks.
- `scripts/test-update-center.cjs`: update-center contract test, wired into the quality workflow.

## Acceptance checklist

- [ ] API returns current version and latest stable release; draft/prerelease excluded.
- [ ] No-release and GitHub-unavailable states do not break application startup.
- [ ] Release history and Persian notes render in the in-app section.
- [ ] An update is announced once per release per device, not on every poll.
- [ ] PWA permission can be granted/denied and the in-app OS-notification switch can be enabled/disabled; denied permission leaves in-app notices working.
- [ ] PWA notification click returns to the update center.
- [ ] Service-worker activation does not silently discard unsaved user work; reload remains user-controlled.
- [ ] Windows native notification appears for update available and downloaded states.
- [ ] Manual Electron check does not falsely report that an update exists merely because the check request returned.
- [ ] Android APK notification/update mechanism tested on a physical Android device.
- [ ] Background push is not advertised until VAPID/FCM delivery works while the app is closed.
- [ ] All update artifacts match the exact release tag/version and have verified hashes.
