# BankResaneh Android APK

The Android client is a small native WebView shell around the canonical Main web/PWA origin. It does not keep a second archive or local database: all programme data and authenticated operations continue through the Main Cloudflare Worker and its central API/D1/B2 services.

## Application identity

- Package ID: `com.banke.rasane`
- Display name: `بانک رسانه`
- Version name and version code are derived from the root `package.json`.
- Minimum Android version: Android 8.0 (API 26).
- Main origin: `https://bankresaneh-visual-preview.ginx11x5frrby9mvb.workers.dev/`

## WebView safeguards

- Only the exact Main Worker origin is kept inside the app.
- Other HTTP(S) links open in the system browser; non-web protocols are blocked.
- HTTPS certificate errors are rejected; cleartext traffic and mixed content are disabled.
- JavaScript, DOM storage and cookies are enabled for the existing web application and login session.
- File selection uses Android's system document picker; downloads use Android Download Manager.

## Updates

The web UI updates through the existing PWA service-worker lifecycle. The Android shell checks the latest public GitHub Release once per day. When a newer release contains `BankResaneh-Android.apk`, it opens the official release page. Android then installs the new APK over the existing app; this requires the same permanent signing key for every release.

## Release signing

Never commit the signing keystore or passwords. The signed release workflow expects these repository Actions secrets:

- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

The user must keep an offline backup of the original keystore and its passwords. Losing or replacing that key prevents Android from installing future APKs as updates over this app. Pull requests build a debug APK only; a final release APK is produced only when the permanent signing secrets are configured.
