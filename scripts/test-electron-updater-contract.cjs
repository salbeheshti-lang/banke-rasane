/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const main = read('electron/main.js');
const preload = read('electron/preload.js');

assert.match(main, /Notification\s*\}\s*=\s*require\('electron'\)/);
assert.match(main, /function showDesktopUpdateNotification\(title, body\)/);
assert.match(main, /Notification\.isSupported\(\)/);
assert.match(main, /showDesktopUpdateNotification\('به‌روزرسانی جدید بانک رسانه'/);
assert.match(main, /showDesktopUpdateNotification\('به‌روزرسانی آمادهٔ نصب است'/);
assert.match(main, /autoUpdater\.autoInstallOnAppQuit\s*=\s*false/);
assert.match(main, /buttons:\s*\['نصب و راه‌اندازی مجدد',\s*'بعداً'\]/);
assert.match(main, /downloadedUpdateReady = true/);
assert.match(main, /id:\s*'install-downloaded-update'/);
assert.match(main, /getMenuItemById\('install-downloaded-update'\)/);
assert.match(main, /if\s*\(response\s*===\s*0\)\s*installDownloadedUpdate\(\)/);
assert.match(main, /ipcMain\.handle\('install-downloaded-update'/);
assert.match(preload, /installDownloadedUpdate:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('install-downloaded-update'\)/);
assert.match(main, /if\s*\(!app\.isPackaged\)\s*return\s*\{\s*ok:\s*false/);
assert.match(main, /if\s*\(manualUpdateCheck\)\s*return\s*\{\s*ok:\s*true,\s*started:\s*false\s*\}/);
assert.match(main, /await autoUpdater\.checkForUpdates\(\);\s*return\s*\{\s*ok:\s*true,\s*started:\s*true\s*\}/);
assert.doesNotMatch(main, /return\s*\{\s*hasUpdate:\s*!!result/);
assert.match(preload, /checkForUpdates:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('check-for-updates'\)/);
console.log('PASS: Electron updates require explicit install confirmation, support native notifications, and expose an honest manual-check status.');
