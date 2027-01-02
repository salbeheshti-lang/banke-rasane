#!/usr/bin/env bash
set -euo pipefail

: "${VERSION_CODE:?VERSION_CODE must be supplied by the workflow}"

adb install -r "$RUNNER_TEMP/BankResaneh-previous-debug.apk"
adb shell run-as com.banke.rasane mkdir -p files
adb shell run-as com.banke.rasane touch files/upgrade-sentinel
adb install -r "$RUNNER_TEMP/BankResaneh-current-debug.apk"
adb shell run-as com.banke.rasane ls files/upgrade-sentinel >/dev/null
adb shell dumpsys package com.banke.rasane | grep -Fq "versionCode=$VERSION_CODE"

adb logcat -c
adb shell am start -n com.banke.rasane/.MainActivity --ez androidBlobDownloadSmoke true

found=0
for attempt in $(seq 1 24); do
  sleep 5
  if adb logcat -d -s BankResaneh:I | grep -Fq "BankResaneh Main Worker page ready"; then
    found=1
    break
  fi
done
if [[ "$found" -ne 1 ]]; then
  adb logcat -d -s BankResaneh:I
  echo "::error::BankResaneh did not finish loading the Main Worker in the Android emulator."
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

adb shell cat /sdcard/Download/bankresaneh-blob-smoke.txt | grep -Fq "BankResaneh blob smoke"
echo "Android install, in-place update, data preservation, Main Worker load, and blob download checks passed."
