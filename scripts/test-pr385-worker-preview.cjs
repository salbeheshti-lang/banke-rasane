/* eslint @typescript-eslint/no-require-imports: off */
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const baseURL = String(process.env.WORKER_URL || '').replace(/\/$/, '');
const password = String(process.env.PREVIEW_ADMIN_PASSWORD || '');
if (!baseURL || !password) throw new Error('WORKER_URL and PREVIEW_ADMIN_PASSWORD are required.');

async function request(path, options = {}) {
  const response = await fetch(baseURL + path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

(async () => {
  const challenge = await request('/api/central/v1/auth/challenge', {
    method: 'POST', body: JSON.stringify({ username: 'admin' }),
  });
  assert.equal(challenge.response.status, 200, 'Preview manager login challenge must succeed');
  assert.ok(challenge.data.challengeId, 'Preview manager challenge ID must be present');

  let derivedKey;
  if (challenge.data.scheme === 'scrypt') {
    derivedKey = crypto.scryptSync(
      password,
      Buffer.from(challenge.data.salt, 'hex'),
      32,
      { N: challenge.data.n, r: challenge.data.r, p: challenge.data.p, maxmem: 256 * 1024 * 1024 },
    ).toString('hex');
  } else if (challenge.data.scheme === 'sha256-salted') {
    derivedKey = crypto.createHash('sha256').update(String(challenge.data.salt) + password).digest('hex');
  } else if (challenge.data.scheme === 'sha256-legacy') {
    derivedKey = crypto.createHash('sha256').update(password).digest('hex');
  } else {
    throw new Error('Unsupported preview password proof scheme: ' + String(challenge.data.scheme));
  }

  const login = await request('/api/central/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', challengeId: challenge.data.challengeId, derivedKey }),
  });
  assert.equal(login.response.status, 200, 'Preview manager login must succeed');
  assert.ok(login.data.token, 'Preview manager session token must be returned');
  assert.equal(login.data.user?.role, 'manager', 'Preview-only account must have manager role');

  const headers = { authorization: 'Bearer ' + login.data.token };
  const configBefore = await request('/api/central/v1/social-bot/config', { headers });
  assert.equal(configBefore.response.status, 200, 'Social bot config must load for the preview manager');

  try {
    const locked = await request('/api/central/v1/social-bot/config', {
      method: 'POST', headers, body: JSON.stringify({ lockSettings: true }),
    });
    assert.equal(locked.response.status, 200, 'Preview manager must be able to enable the bot settings lock');
    assert.equal(locked.data.settingsLocked, true, 'Bot settings lock must become active');

    const lockedRead = await request('/api/central/v1/social-bot/config', { headers });
    assert.equal(lockedRead.data.settingsLocked, true, 'Bot settings lock must persist in isolated Preview D1');
  } finally {
    const unlocked = await request('/api/central/v1/social-bot/config', {
      method: 'POST', headers, body: JSON.stringify({ lockSettings: false }),
    });
    assert.equal(unlocked.response.status, 200, 'Preview bot settings lock must be reset after the smoke test');
    assert.equal(unlocked.data.settingsLocked, false, 'Preview bot settings lock must end in the unlocked state');
  }

  const article = await request('/api/central/v1/decor-source-preview', {
    method: 'POST', headers, body: JSON.stringify({ title: 'Example domain', url: 'https://example.com/' }),
  });
  assert.equal(article.response.status, 200, 'Authenticated Firecrawl source preview must fetch a public article page');
  assert.ok(String(article.data.text || '').length > 100, 'Firecrawl source preview must return extracted page text');
  assert.equal(article.data.source, 'firecrawl', 'Article text must come from the configured Firecrawl provider');

  console.log('PR 385 isolated Preview smoke tests passed: manager login, lock/unlock persistence, and authenticated Firecrawl article fetch.');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
