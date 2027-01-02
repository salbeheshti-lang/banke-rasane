# BankResaneh Android APK

The Android client is a small native WebView shell around the canonical Main web/PWA origin. It does not keep a second archive or local database: all programme data and authenticated operations continue through the Main Cloudflare Worker and its central API/D1/B2 services.

## Application identity

- Package ID: `com.banke.rasane`
- Display name: `بانک رسانه`
- Version name and version code are derived from the root `package.json`.
- Minimum Android version: Android 8.0 (API 26).
- Main origin: `https://bankresaneh-visual-preview.ginx11x5frrby9mvb.workers.dev/`

## WebView safeguards and features

- Only the exact Main Worker origin is kept inside the app.
- Other HTTP(S) links open in the system browser; non-web protocols are blocked.
- HTTPS certificate errors are rejected; cleartext traffic and mixed-content downgrades are disabled.
- JavaScript, DOM storage and cookies are enabled for the existing web application and login session.
- File selection uses Android's system document picker; downloads use Android Download Manager.
- The PWA service worker continues to update the web interface independently of the native APK shell.

## APK update path

The app checks the latest public GitHub Release once per day. When a newer release contains `BankResaneh-Android.apk`, it opens the official release page. Android installs the new APK over the existing app only if it has the same package ID and the same permanent signing key.

## Private signing key — keep it on the user's Windows device

The private key must never be committed to GitHub, uploaded as a GitHub Actions secret, or sent through chat. CI deliberately builds an unsigned release APK. The signing key is generated and used locally on the user's Windows computer.

1. Download the `BankResaneh-Android-unsigned` artifact from the successful Android workflow run.
2. Install Android Studio (or Android SDK Build Tools) and ensure `keytool` is available from Java and `apksigner.bat` / `zipalign.exe` are available under the Android SDK Build Tools directory.
3. On the first signing only, run PowerShell and choose a strong password when `keytool` prompts:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\sign-android-apk.ps1 -UnsignedApk .\BankResaneh-Android-unsigned.apk -CreateKey
   ```

4. The script creates the permanent key at `%USERPROFILE%\BankResaneh\Signing\bankresaneh-release.p12`, restricts the folder to the current Windows user, signs the APK, and verifies the signature.
5. Keep an encrypted offline backup of the keystore and store its password in a password manager. Never regenerate or replace this key after the first public APK release.
6. For later versions, run the same script without `-CreateKey`. Optionally add `-UploadToRelease -ReleaseTag v5.4.7` if GitHub CLI is installed and authenticated; otherwise upload the resulting `BankResaneh-Android.apk` to the matching GitHub Release through the browser.

## Automated update test

On pull requests, CI builds a previous and current debug APK with the same temporary CI-only debug key, installs the previous version in an Android emulator, writes a data-preservation sentinel, upgrades in place, and verifies the sentinel and current version. This validates Android's update path without exposing or using the user's permanent signing key.

The debug APK is for CI/testing only. The unsigned release APK is the input to the local signing script; neither is the final installable release until signed with the user's permanent key.
