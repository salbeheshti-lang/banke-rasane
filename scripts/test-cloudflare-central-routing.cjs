/* eslint @typescript-eslint/no-require-imports: off */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'src/lib/api.ts'), 'utf8');

assert.match(source, /const SERVER_URL_SOURCE_KEY = 'bankresaneh_server_url_source'/,
  'Cloudflare server overrides must have an explicit provenance marker');

const storedBase = source.slice(source.indexOf('function getStoredApiBase()'), source.indexOf('export function getApiBase()'));
assert.match(storedBase, /if \(isHostedPreview\(\)\)[\s\S]*SERVER_URL_SOURCE_KEY[\s\S]*!== 'manual'[\s\S]*return null/,
  'legacy localStorage server_url values must not bypass the Cloudflare central D1/B2 API');

const setter = source.slice(source.indexOf('export function setApiBase'), source.indexOf('/** Last authenticated identity'));
assert.match(setter, /localStorage\.setItem\(SERVER_URL_SOURCE_KEY, 'manual'\)/,
  'an explicit server selection in Settings must remain supported');
assert.match(setter, /localStorage\.removeItem\(SERVER_URL_SOURCE_KEY\)/,
  'resetting the server must restore the Cloudflare central API');

assert.match(source, /export function usesCentralApi\(\): boolean \{ return isHostedPreview\(\) && !getStoredApiBase\(\); \}/,
  'Cloudflare defaults to central API unless the user explicitly selects a custom server');

console.log('PASS Cloudflare central API routing ignores stale legacy server_url values and preserves explicit future server switching (5 assertions).');
