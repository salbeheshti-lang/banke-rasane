[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$UnsignedApk,

    [string]$OutputApk = (Join-Path (Get-Location) "BankResaneh-Android.apk"),

    [string]$KeyDirectory = (Join-Path $env:USERPROFILE "BankResaneh\Signing"),

    [string]$KeyAlias = "bankresaneh-release",

    [switch]$CreateKey,

    [switch]$UploadToRelease,

    [string]$ReleaseTag
)

$ErrorActionPreference = "Stop"

function Resolve-Keytool {
    $command = Get-Command keytool.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }

    $candidates = @()
    if ($env:JAVA_HOME) {
        $candidates += (Join-Path $env:JAVA_HOME "bin\keytool.exe")
    }
    $candidates += "C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe"

    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) { return $candidate }
    }
    throw "keytool.exe was not found. Install Android Studio or a JDK and make keytool available."
}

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

$keytool = Resolve-Keytool
$keyStorePath = Join-Path $KeyDirectory "bankresaneh-release.p12"

if ($CreateKey) {
    if (Test-Path $keyStorePath) {
        throw "A signing key already exists at $keyStorePath. Refusing to overwrite the permanent key."
    }

    New-Item -ItemType Directory -Path $KeyDirectory -Force | Out-Null
    $principal = (& whoami).Trim()
    & icacls.exe $KeyDirectory /inheritance:r /grant:r ("{0}:(OI)(CI)F" -f $principal) | Out-Null

    Write-Host "Creating the permanent BankResaneh signing key locally. Choose and save a strong password when prompted."
    & $keytool -genkeypair -v -keystore $keyStorePath -storetype PKCS12 -alias $KeyAlias -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=BankResaneh Release, OU=Android, O=BankResaneh, C=DE"

    if ($LASTEXITCODE -ne 0) {
        throw "keytool failed to create the signing key."
    }

    Write-Host "Permanent key created locally. Do not upload or share the keystore or its password."
    & $keytool -list -v -keystore $keyStorePath -alias $KeyAlias
    if ($LASTEXITCODE -ne 0) {
        throw "Could not verify the newly created keystore."
    }
}

if (-not (Test-Path $keyStorePath -PathType Leaf)) {
    throw "Signing key not found at $keyStorePath. Run once with -CreateKey to generate it locally."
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

    Write-Host "Signing locally. apksigner will prompt for the keystore password."
    & $apksigner sign --ks $keyStorePath --ks-key-alias $KeyAlias --out $OutputApk $alignedApk
    if ($LASTEXITCODE -ne 0) { throw "apksigner failed to sign the APK." }

    Write-Host "Verifying APK signature and certificate fingerprint..."
    & $apksigner verify --verbose --print-certs $OutputApk
    if ($LASTEXITCODE -ne 0) { throw "APK signature verification failed." }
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
