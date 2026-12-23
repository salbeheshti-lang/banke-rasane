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
const centralServerSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'central-server.cjs'), 'utf8');
assert(centralServerSource.includes("mode: 'cloudflare-worker'") && centralServerSource.includes("'/api/central/v1/health'"),
  'new desktop central connections must verify the Cloudflare D1 Worker endpoint');
assert(mainSource.includes("centralConfig.mode !== 'cloudflare-worker'"),
  'Cloudflare Worker mode must not be added to the legacy Bun API allowlist');
assert(mainSource.includes('mode: config.mode') && preloadSource.includes('getCentralServerSync'),
  'Electron must expose the explicit backend mode to the renderer before React starts');
assert(centralSettingsSource.includes('Cloudflare Worker') && centralSettingsSource.includes('دوپارگی داده'),
  'desktop settings must explain the Worker target and fail-closed offline behavior');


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
