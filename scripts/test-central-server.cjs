/* eslint @typescript-eslint/no-require-imports: off */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  configPath,
  DEFAULT_CENTRAL_WORKER_URL,
  validateCentralServerUrl,
  readCentralServerConfig,
  writeCentralServerConfig,
  testCentralServer,
} = require('../electron/central-server.cjs');

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bankresaneh-central-server-'));
  const originalFetch = global.fetch;
  try {
    assert.equal(validateCentralServerUrl('https://api.example.com').origin, 'https://api.example.com');

    const electronMain = fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8');
    assert.match(electronMain, /if \(centralConfig\.url\) \{/, 'Worker origins must be included in the Next.js authenticated API allow-list');
    assert.doesNotMatch(electronMain, /centralConfig\.mode !== 'cloudflare-worker'/, 'Worker mode must not be excluded from the authenticated API allow-list');

    // A genuinely fresh profile joins Main centrally; local mode is an
    // explicit persisted choice, not the absence of a config file.
    assert.deepEqual(readCentralServerConfig(temp), {
      url: DEFAULT_CENTRAL_WORKER_URL,
      lastCentralUrl: DEFAULT_CENTRAL_WORKER_URL,
      mode: 'cloudflare-worker',
      updatedAt: null,
    });
    assert.equal(validateCentralServerUrl('http://127.0.0.1:3002').origin, 'http://127.0.0.1:3002');
    assert.equal(validateCentralServerUrl('http://api.example.com').ok, false);
    assert.equal(validateCentralServerUrl('ftp://api.example.com').ok, false);
    assert.equal(validateCentralServerUrl('https://user:pass@api.example.com').ok, false);
    assert.equal(validateCentralServerUrl('https://api.example.com/api').ok, false);
    assert.equal(validateCentralServerUrl('https://api.example.com/?token=x').ok, false);
    assert.equal(validateCentralServerUrl('https://api.example.com/#fragment').ok, false);

    assert.equal(writeCentralServerConfig(temp, 'http://127.0.0.1:3002').ok, false,
      'new Cloudflare Worker selections must require HTTPS while local standalone mode remains separate');

    const saved = writeCentralServerConfig(temp, 'https://api.example.com/');
    assert.equal(saved.ok, true);
    assert.equal(saved.requiresRestart, true);
    assert.equal(readCentralServerConfig(temp).url, 'https://api.example.com');
    assert.equal(readCentralServerConfig(temp).mode, 'cloudflare-worker');

    fs.writeFileSync(configPath(temp), JSON.stringify({ url: 'https://api.example.com', lastCentralUrl: 'https://api.example.com' }), 'utf8');
    assert.equal(readCentralServerConfig(temp).mode, 'legacy', 'existing desktop settings must remain legacy until deliberately upgraded');
    const upgradedMode = writeCentralServerConfig(temp, 'https://api.example.com');
    assert.equal(upgradedMode.requiresRestart, true, 'switching legacy to Worker mode on the same origin must restart the backend session');
    assert.equal(readCentralServerConfig(temp).mode, 'cloudflare-worker');

    const unchanged = writeCentralServerConfig(temp, 'https://api.example.com');
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.requiresRestart, false);

    const reverted = writeCentralServerConfig(temp, '');
    assert.equal(reverted.ok, true);
    assert.equal(reverted.requiresRestart, true);
    assert.equal(reverted.config.url, null);
    assert.equal(reverted.config.lastCentralUrl, 'https://api.example.com');
    assert.equal(readCentralServerConfig(temp).mode, 'local', 'an explicit local choice must survive restart');
    assert.equal(readCentralServerConfig(temp).url, null);

    let healthRequestUrl = '';
    global.fetch = async (url) => {
      healthRequestUrl = String(url);
      return new Response(JSON.stringify({ status: 'ok', provider: 'cloudflare-d1', showsCount: 1302 }), {
      status: 200, headers: { 'content-type': 'application/json' },
      });
    };
    const healthy = await testCentralServer('https://api.example.com');
    assert.equal(healthRequestUrl, 'https://api.example.com/api/central/v1/health');
    assert.equal(healthy.ok, true);
    assert.equal(healthy.showsCount, 1302);
    assert.equal(healthy.mediaStorageReady, null);

    global.fetch = async () => new Response('unavailable', { status: 503 });
    const unavailable = await testCentralServer('https://api.example.com');
    assert.equal(unavailable.ok, false);

    fs.writeFileSync(configPath(temp), '{broken json', 'utf8');
    assert.deepEqual(readCentralServerConfig(temp), {
      url: DEFAULT_CENTRAL_WORKER_URL,
      lastCentralUrl: DEFAULT_CENTRAL_WORKER_URL,
      mode: 'cloudflare-worker',
      updatedAt: null,
    });

    console.log('PASS fresh-install Main Worker default, explicit local-mode persistence, URL validation, legacy upgrade, D1 health-check and local revert.');
  } finally {
    global.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
