[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$UnsignedApk,

    [string]$OutputApk = (Join-Path (Get-Location) "BankResaneh-Android.apk"),

    [string]$KeyDirectory = (Join-Path $env:USERPROFILE "BankResaneh\Signing"),

    [string]$KeyStorePath = (Join-Path $KeyDirectory "bankresaneh-release-upload.jks"),

    [string]$KeyAlias = "bankresaneh-android-release",

    [switch]$UploadToRelease,

    [string]$ReleaseTag
)

$ErrorActionPreference = "Stop"

function Resolve-AndroidBuildTool([string]$ToolName) {
    $sdk = $env:ANDROID_SDK_ROOT
    if (-not $sdk) { $sdk = $env:ANDROID_HOME }
    if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA "Android\Sdk" }

    $root = Join-Path $sdk "build-tools"
    if (-not (Test-Path $root)) {
        throw "Android SDK Build Tools were not found. Install Build Tools from Android Studio SDK Manager."
    }

    $versions = Get-ChildItem $root -Directory | Sort-Object {
        try { [version]($_.Name -replace '-.*$', '') } catch { [version]"0.0" }
    } -Descending

    foreach ($version in $versions) {
        $candidate = Join-Path $version.FullName $ToolName
        if (Test-Path $candidate) { return $candidate }
        $candidateBat = "$candidate.bat"
        if (Test-Path $candidateBat) { return $candidateBat }
    }
    throw "$ToolName was not found in Android SDK Build Tools."
}

$inputPath = (Resolve-Path $UnsignedApk).Path
if (-not (Test-Path $inputPath -PathType Leaf)) {
    throw "Unsigned APK not found: $inputPath"
}
if (-not (Test-Path $KeyStorePath -PathType Leaf)) {
    throw "The existing permanent BankResaneh JKS was not found: $KeyStorePath. Copy the already-created bankresaneh-release-upload.jks there; do not generate a replacement key."
}
if ([string]::IsNullOrWhiteSpace($KeyAlias) -or $KeyAlias -ne "bankresaneh-android-release") {
    throw "Refusing to sign with an unexpected alias. The permanent release alias is bankresaneh-android-release."
}

$keytoolCommand = Get-Command keytool.exe -ErrorAction SilentlyContinue
$keytoolPath = if ($keytoolCommand) { $keytoolCommand.Source } else { $null }
if (-not $keytoolPath -and $env:JAVA_HOME) {
    $candidate = Join-Path $env:JAVA_HOME "bin\keytool.exe"
    if (Test-Path $candidate) { $keytoolPath = $candidate }
}
if (-not $keytoolPath) {
    $candidate = "C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe"
    if (Test-Path $candidate) { $keytoolPath = $candidate }
}
if (-not $keytoolPath) { throw "keytool.exe was not found. Install Android Studio or a JDK." }

Write-Host "Checking the existing permanent JKS, alias, and certificate identity. Enter the saved keystore password when prompted."
$keyInfo = & $keytoolPath -list -v -storetype JKS -keystore $KeyStorePath -alias $KeyAlias 2>&1
if ($LASTEXITCODE -ne 0) { throw "The existing JKS or permanent alias could not be verified." }
$keyInfoText = $keyInfo -join "`n"
$expectedFingerprint = "0E:C2:11:EB:3C:72:CB:D8:C7:F4:0D:64:C1:14:02:75:15:C3:9A:49:21:34:0C:2A:05:55:09:2C:07:F1:9A:95"
if ($keyInfoText -notmatch ("(?im)^\s*SHA256:\s*" + [regex]::Escape($expectedFingerprint) + "\s*$")) {
    throw "The JKS certificate fingerprint does not match the previously verified permanent BankResaneh release identity. Refusing to sign."
}

$zipalign = Resolve-AndroidBuildTool "zipalign.exe"
$apksigner = Resolve-AndroidBuildTool "apksigner.bat"

$outputDirectory = Split-Path -Parent $OutputApk
if ($outputDirectory -and -not (Test-Path $outputDirectory)) {
    New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
}

$alignedApk = Join-Path $env:TEMP ("BankResaneh-aligned-" + [guid]::NewGuid().ToString("N") + ".apk")

try {
    Write-Host "Aligning the APK..."
    & $zipalign -f -p 4 $inputPath $alignedApk
    if ($LASTEXITCODE -ne 0) { throw "zipalign failed." }

    Write-Host "Signing locally with the existing permanent JKS. The signing tool will prompt for the saved password; no password is written to the command line."
    & $apksigner sign --ks-type JKS --ks $KeyStorePath --ks-key-alias $KeyAlias --out $OutputApk $alignedApk
    if ($LASTEXITCODE -ne 0) { throw "apksigner failed to sign the APK." }

    Write-Host "Verifying APK signature and certificate fingerprint..."
    $verifyOutput = & $apksigner verify --verbose --print-certs $OutputApk 2>&1
    if ($LASTEXITCODE -ne 0) { throw "APK signature verification failed." }
    $verifyText = $verifyOutput -join "`n"
    $expectedDigest = "0ec211eb3c72cbd8c7f40d64c114027515c39a4921340c2a0555092c07f19a95"
    if ($verifyText -notmatch ("(?im)certificate SHA-256 digest:\s*" + [regex]::Escape($expectedDigest) + "\s*$")) {
        throw "The signed APK certificate does not match the permanent BankResaneh release identity."
    }

    $sha256 = (Get-FileHash -LiteralPath $OutputApk -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host "Signed APK SHA-256: $sha256"
}
finally {
    if (Test-Path $alignedApk) {
        Remove-Item $alignedApk -Force
    }
}

Write-Host "Signed APK ready: $OutputApk"

if ($UploadToRelease) {
    if ([string]::IsNullOrWhiteSpace($ReleaseTag)) {
        throw "Provide -ReleaseTag, for example -ReleaseTag v5.4.7."
    }
    $gh = Get-Command gh.exe -ErrorAction SilentlyContinue
    if (-not $gh) { $gh = Get-Command gh -ErrorAction SilentlyContinue }
    if (-not $gh) {
        throw "GitHub CLI was not found. Upload the signed APK to the release page in your browser instead."
    }

    & $gh.Source release upload $ReleaseTag $OutputApk --clobber
    if ($LASTEXITCODE -ne 0) {
        throw "GitHub CLI could not upload the signed APK. You can upload it manually from the release page."
    }
}
