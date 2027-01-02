#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP must be set}"
: "${VERSION_CODE:?VERSION_CODE must be set}"

adb install -r "$RUNNER_TEMP/BankResaneh-previous-debug.apk"
adb shell run-as com.banke.rasane mkdir -p files
adb shell run-as com.banke.rasane touch files/upgrade-sentinel

adb install -r "$RUNNER_TEMP/BankResaneh-current-debug.apk"
adb shell run-as com.banke.rasane ls files/upgrade-sentinel >/dev/null
adb shell dumpsys package com.banke.rasane | grep -q "versionCode=$VERSION_CODE"

adb logcat -c
adb shell am start -n com.banke.rasane/.MainActivity --ez androidBlobDownloadSmoke true

found=0
for attempt in $(seq 1 24); do
  sleep 5
  if adb logcat -d -s BankResaneh:I | grep -q "BankResaneh Main Worker page ready"; then
    found=1
    break
  fi
done

if [[ "$found" -ne 1 ]]; then
  echo "::error::Android app did not report that the Main Worker page became ready."
  adb logcat -d -s BankResaneh:I
  exit 1
fi

blob_found=0
for attempt in $(seq 1 20); do
  if adb shell test -f /sdcard/Download/bankresaneh-blob-smoke.txt; then
    blob_found=1
    break
  fi
  sleep 2
done

if [[ "$blob_found" -ne 1 ]]; then
  echo "::error::Android WebView blob download bridge did not create the expected Downloads file."
  adb logcat -d -s BankResaneh:I
  exit 1
fi

adb shell cat /sdcard/Download/bankresaneh-blob-smoke.txt | grep -q "BankResaneh blob smoke"
echo "Android upgrade preservation and WebView blob download smoke tests passed."
