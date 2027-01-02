# BankResaneh Android APK

The Android client is a native WebView shell around the canonical Main web/PWA origin. It does not keep a second archive or local database: programme data and authenticated operations continue through the Main Cloudflare Worker and its central API/D1/B2 services.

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
- File selection uses Android's system document picker; HTTPS downloads use Android Download Manager. Blob-based PDF/Excel exports are bridged into Android Downloads on Android 10+; Android 8–9 saves them in the app's private downloads folder and opens them with the system viewer.
- The PWA service worker continues to update the web interface independently of the native APK shell.

## APK update path

The app checks the latest public GitHub Release once per day. When a newer release contains `BankResaneh-Android.apk`, it opens the official release page. Android installs an update over the existing app only when it has the same package ID and is signed with the same permanent private key.

## Signing with the already-created permanent key

The permanent signing identity has already been created and verified. **Do not create another key, change its alias, or upload the private key/password to GitHub or chat.** The same key must sign every public APK update.

- Keystore filename: `bankresaneh-release-upload.jks`
- Keystore type: `JKS`
- Alias: `bankresaneh-android-release`
- Public certificate SHA-256 fingerprint: `0E:C2:11:EB:3C:72:CB:D8:C7:F4:0D:64:C1:14:02:75:15:C3:9A:49:21:34:0C:2A:05:55:09:2C:07:F1:9A:95`

Keep the keystore and its separate credentials file in a private, backed-up location. The private key is not needed by GitHub Actions: CI deliberately creates an unsigned release APK, and signing is performed locally.

### Sign the APK on Windows

1. Download the `BankResaneh-Android-unsigned` artifact from the successful Android workflow run and extract `BankResaneh-Android-unsigned.apk`.
2. Copy the already-saved `bankresaneh-release-upload.jks` into `%USERPROFILE%\BankResaneh\Signing\`. Keep the credentials file private and do not put it in the repository.
3. Install Android Studio (or Android SDK Build Tools) and ensure `keytool.exe`, `apksigner.bat`, and `zipalign.exe` are available.
4. From the repository root, run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\sign-android-apk.ps1 -UnsignedApk .\BankResaneh-Android-unsigned.apk
   ```

   If the JKS is stored elsewhere, pass its exact path with `-KeyStorePath "C:\path\to\bankresaneh-release-upload.jks"`.

5. Enter the existing keystore/key password only when the signing tools prompt. The script checks the exact alias, signs the aligned APK, verifies the APK signature, and prints its SHA-256 checksum.
6. Keep the signed `BankResaneh-Android.apk` private until the matching version's release is explicitly approved. Do not upload a different key or replace the existing one.

For an already-approved matching release tag, the script can optionally upload the signed APK when GitHub CLI is installed and authenticated, using `-UploadToRelease -ReleaseTag v5.4.7`. Otherwise, upload the signed APK to the matching GitHub Release through the browser.

## Automated update test

On pull requests, CI builds a previous and current debug APK with the same temporary CI-only debug key, installs the previous version in an Android emulator, writes a data-preservation sentinel, upgrades in place, and verifies the sentinel and current version. This validates Android's update path without exposing or using the user's permanent signing key.

The debug APK is for CI/testing only. The unsigned release APK is the input to the local signing script; neither is a final installable release until signed with the permanent key above.
