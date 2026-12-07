/* eslint @typescript-eslint/no-require-imports: off */
'use strict';

const assert = require('node:assert/strict');
const { classifyNavigation } = require('../electron/navigation-policy.cjs');
const { buildContextMenuTemplate } = require('../electron/context-menu.cjs');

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
