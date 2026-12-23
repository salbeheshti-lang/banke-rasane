/* eslint @typescript-eslint/no-require-imports: off */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  configPath,
  validateCentralServerUrl,
  readCentralServerConfig,
  writeCentralServerConfig,
  writeStorageRootConfig,
  testCentralServer,
} = require('../electron/central-server.cjs');

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bankresaneh-central-server-'));
  const originalFetch = global.fetch;
  try {
    assert.equal(validateCentralServerUrl('https://api.example.com').origin, 'https://api.example.com');
    assert.equal(validateCentralServerUrl('http://127.0.0.1:3002').origin, 'http://127.0.0.1:3002');
    assert.equal(writeCentralServerConfig(temp, 'http://127.0.0.1:3002').ok, false,
      'new central Worker selections must require HTTPS even though legacy local API URL validation remains available');
    assert.equal(validateCentralServerUrl('http://api.example.com').ok, false);
    assert.equal(validateCentralServerUrl('ftp://api.example.com').ok, false);
    assert.equal(validateCentralServerUrl('https://user:pass@api.example.com').ok, false);
    assert.equal(validateCentralServerUrl('https://api.example.com/api').ok, false);
    assert.equal(validateCentralServerUrl('https://api.example.com/?token=x').ok, false);
    assert.equal(validateCentralServerUrl('https://api.example.com/#fragment').ok, false);

    const saved = writeCentralServerConfig(temp, 'https://api.example.com/');
    assert.equal(saved.ok, true);
    assert.equal(saved.requiresRestart, true);
    assert.equal(readCentralServerConfig(temp).url, 'https://api.example.com');
    assert.equal(readCentralServerConfig(temp).mode, 'cloudflare-worker');
    fs.writeFileSync(configPath(temp), JSON.stringify({ url: 'https://api.example.com', lastCentralUrl: 'https://api.example.com' }), 'utf8');
    assert.equal(readCentralServerConfig(temp).mode, 'legacy', 'existing desktop server settings must not be silently reinterpreted as Cloudflare Worker mode');
    const upgradedMode = writeCentralServerConfig(temp, 'https://api.example.com');
    assert.equal(upgradedMode.requiresRestart, true, 'switching legacy to Worker mode on the same origin must invalidate the old backend session');

    const unchanged = writeCentralServerConfig(temp, 'https://api.example.com');
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.requiresRestart, false);

    const reverted = writeCentralServerConfig(temp, '');
    assert.equal(reverted.ok, true);
    assert.equal(reverted.requiresRestart, true);
    assert.equal(reverted.config.url, null);
    assert.equal(reverted.config.mode, 'local');
    assert.equal(reverted.config.lastCentralUrl, 'https://api.example.com');

    const selectedStorage = path.join(temp, 'custom-media-root');
    const storageSaved = writeStorageRootConfig(temp, selectedStorage);
    assert.equal(storageSaved.ok, true);
    assert.equal(storageSaved.requiresRestart, true);
    assert.equal(readCentralServerConfig(temp).storageRoot, selectedStorage);
    assert.equal(writeStorageRootConfig(temp, 'relative/path').ok, false);
    const storageReset = writeStorageRootConfig(temp, '');
    assert.equal(storageReset.ok, true);
    assert.equal(storageReset.config.storageRoot, null);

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
    assert.deepEqual(readCentralServerConfig(temp), { url: null, lastCentralUrl: null, storageRoot: null, mode: 'local', updatedAt: null });

    console.log('PASS central-server URL validation, persistence, local revert, health-check and corrupt-config recovery (29 assertions).');
  } finally {
    global.fetch = originalFetch;
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
