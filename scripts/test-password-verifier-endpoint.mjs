import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { Database } from 'bun:sqlite';

async function reservePort() {
  const server = createServer();
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const address = server.address();
  const port = address.port;
  await new Promise(resolvePromise => server.close(resolvePromise));
  return port;
}

const tempDir = mkdtempSync(join(tmpdir(), 'bankresaneh-password-verifier-'));
const dbPath = join(tempDir, 'verifier.sqlite');
const port = await reservePort();
const secret = randomBytes(32).toString('hex');
const password = 'Preview verifier test passphrase 2026';
const salt = randomBytes(16).toString('hex');
const hash = scryptSync(password, salt, 32, {
  N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024,
}).toString('hex');
const passwordHash = `scrypt$${2 ** 17}$8$1$${salt}$${hash}`;

const api = spawn('bun', ['index.js'], {
  cwd: resolve('mini-services/api-service'),
  env: {
    ...process.env,
    PORT: String(port),
    BANKRESANEH_HOST: '127.0.0.1',
    DB_PATH: dbPath,
    BANKRESANEH_PASSWORD_VERIFY_SECRET: secret,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let output = '';
api.stdout.on('data', chunk => { output += chunk.toString(); });
api.stderr.on('data', chunk => { output += chunk.toString(); });

const base = `http://127.0.0.1:${port}`;
async function waitForApi() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (api.exitCode !== null) throw new Error(`API exited early:\n${output}`);
    try {
      const response = await fetch(base + '/api/health');
      if (response.ok) return;
    } catch {}
    await new Promise(resolvePromise => setTimeout(resolvePromise, 200));
  }
  throw new Error(`API did not become ready:\n${output}`);
}

try {
  await waitForApi();
  const db = new Database(dbPath);
  try {
    db.prepare(`INSERT INTO users
      (username, password_hash, role, name, created_at, is_active, is_super_admin, permissions)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('verifier_test', passwordHash, 'viewer', 'Verifier Test', Math.floor(Date.now() / 1000), 1, 0, '');
  } finally {
    db.close();
  }

  const verify = async (candidatePassword, key = secret) => fetch(base + '/api/internal/verify-password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-BankResaneh-Internal-Key': key,
    },
    body: JSON.stringify({ password: candidatePassword, passwordHash }),
  });

  const valid = await verify(password);
  assert.equal(valid.status, 200, 'valid internal key should reach verifier');
  assert.deepEqual(await valid.json(), { valid: true }, 'current scrypt hash should verify');
  assert.match(valid.headers.get('cache-control') || '', /no-store/i, 'verification response must not be cached');

  const invalidPassword = await verify('incorrect password');
  assert.equal(invalidPassword.status, 200);
  assert.deepEqual(await invalidPassword.json(), { valid: false }, 'incorrect password must fail closed');

  const invalidKey = await verify(password, randomBytes(32).toString('hex'));
  assert.equal(invalidKey.status, 404, 'invalid internal key must not reveal verifier behavior');

  const dbAfter = new Database(dbPath);
  try {
    assert.equal(dbAfter.query('SELECT COUNT(*) AS count FROM sessions').get().count, 0,
      'password verifier must never create an application session');
  } finally {
    dbAfter.close();
  }

  console.log('Internal Preview password verifier passed: scrypt valid/invalid, secret gate, no-store, no session side effects.');
} finally {
  api.kill('SIGTERM');
  await new Promise(resolvePromise => {
    if (api.exitCode !== null) return resolvePromise();
    api.once('exit', resolvePromise);
    setTimeout(resolvePromise, 3000);
  });
  rmSync(tempDir, { recursive: true, force: true });
}
