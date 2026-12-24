/* eslint @typescript-eslint/no-require-imports: off */
'use strict';

const assert = require('node:assert/strict');
const { classifyNavigation } = require('../electron/navigation-policy.cjs');
const { buildContextMenuTemplate } = require('../electron/context-menu.cjs');
const fs = require('node:fs');
const path = require('node:path');
const mainSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
const preloadSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
assert(mainSource.includes('اتصال به سرور مرکزی'), 'Windows menu must expose central-server settings');
assert(mainSource.includes("preload: path.join(__dirname, 'preload.js')"), 'main window must load the isolated preload bridge');
assert(mainSource.includes('buildContextMenuTemplate(params)'), 'central-server changes must preserve the native Paste/context menu');
assert(preloadSource.includes('contextBridge.exposeInMainWorld'), 'preload must expose only the narrow desktop bridge');
assert(mainSource.includes('central-server:choose-storage') && mainSource.includes('central-server:set-storage'), 'main process must own the native media directory picker and persistence');
assert(preloadSource.includes('chooseStorageDirectory') && preloadSource.includes('setStorageRoot'), 'storage path selection must be exposed only through preload IPC');
const centralSettingsSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'central-server.html'), 'utf8');
assert(centralSettingsSource.includes('btn-choose-storage') && centralSettingsSource.includes('btn-save-storage'), 'central settings window must expose the storage directory controls');
assert(!mainSource.includes('toPrismaSqliteUrl'), 'Electron must not construct an obsolete Prisma SQLite URL');
assert(!mainSource.includes('translation-rate-limit.sqlite'), 'Electron must not create an unused Prisma translation database');
assert(!mainSource.includes('DATABASE_URL'), 'Electron must not inject the obsolete Prisma DATABASE_URL into the Next.js runtime');
assert(!mainSource.includes('toPrismaSqliteUrl'), 'Electron must not construct an obsolete Prisma SQLite URL');
assert(!mainSource.includes('translation-rate-limit.sqlite'), 'Electron must not create an unused Prisma translation database');
assert(!mainSource.includes('DATABASE_URL'), 'Electron must not inject the obsolete Prisma DATABASE_URL into the Next.js runtime');
assert(mainSource.includes('DB_PATH: dbPath'), 'the explicit local/offline Bun API SQLite database must remain available');
const envExample = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
assert(envExample.includes('DB_PATH=') && !envExample.includes('DATABASE_URL'), '.env.example must document only the supported local/offline SQLite path');


const port = 3000;

for (const url of [
  'http://127.0.0.1:3000/',
  'http://localhost:3000/programs',
]) {
  assert.deepEqual(classifyNavigation(url, port), { action: 'allow' });
}

for (const url of [
  'https://example.com/',
  'http://example.com/',
  'http://127.0.0.1.evil.example:3000/',
  'http://127.0.0.1:3001/',
]) {
  // These URLs must never remain in Electron's main frame. Ordinary web URLs
  // are handed to the system browser, including lookalike hosts and wrong ports.
  assert.equal(classifyNavigation(url, port).action, 'external', url);
}

for (const url of [
  'file:///etc/passwd',
  'javascript:alert(1)',
  'data:text/html,hello',
  'not a url',
]) {
  assert.equal(classifyNavigation(url, port).action, 'block', url);
}

const editable = buildContextMenuTemplate({isEditable:true,editFlags:{canUndo:true,canCut:true,canCopy:true,canPaste:true}});
assert(editable.some(item=>item.role==='paste' && item.enabled),'editable inputs must expose Paste');
const readOnly = buildContextMenuTemplate({isEditable:false,selectionText:'selected',editFlags:{canCopy:true}});
assert.deepEqual(readOnly.map(item=>item.role),['copy','selectAll']);
assert.deepEqual(buildContextMenuTemplate({isEditable:false,selectionText:''}),[]);
console.log('PASS Electron navigation policy and native context-menu behavior.');
