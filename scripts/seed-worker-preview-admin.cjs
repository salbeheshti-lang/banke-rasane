/* eslint @typescript-eslint/no-require-imports: off */
'use strict';

const { execFileSync } = require('node:child_process');
const { createHmac, randomBytes, scryptSync } = require('node:crypto');
const fs = require('node:fs');

const previewName = 'bankresaneh-pr385';
const databaseName = 'bankresaneh-main-preview';
const password = String(process.env.PREVIEW_ADMIN_PASSWORD || '');
if (!password) throw new Error('PREVIEW_ADMIN_PASSWORD GitHub secret is required to seed the isolated preview manager.');

function wrangler(args) {
  return execFileSync('bunx', ['wrangler', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

function findCount(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findCount(item);
      if (found !== null) return found;
    }
  } else if (value && typeof value === 'object') {
    if (Object.prototype.hasOwnProperty.call(value, 'count')) return Number(value.count);
    for (const item of Object.values(value)) {
      const found = findCount(item);
      if (found !== null) return found;
    }
  }
  return null;
}

const query = wrangler([
  'd1', 'execute', databaseName, '--remote',
  '--command', "SELECT COUNT(*) AS count FROM users WHERE username = 'admin'",
  '--json', '--config', 'wrangler.preview-migrations.jsonc',
]);
const count = findCount(JSON.parse(query));
if (count === null || !Number.isFinite(count)) throw new Error('Could not verify whether the isolated preview manager account exists.');

if (count > 0) {
  const existing = JSON.parse(wrangler(['preview', 'secret', 'list', '--name', previewName, '--json', '--config', 'wrangler.jsonc']));
  const names = new Set();
  const collectNames = value => {
    if (Array.isArray(value)) value.forEach(collectNames);
    else if (value && typeof value === 'object') {
      if (typeof value.name === 'string') names.add(value.name);
      Object.values(value).forEach(collectNames);
    }
  };
  collectNames(existing);
  if (!names.has('BANKRESANEH_AUTH_PEPPER')) {
    throw new Error('Preview manager exists but its preview-only auth pepper is missing; refusing to rotate keys and invalidate stored credentials.');
  }
  const missingKeys = {};
  if (!names.has('BANKRESANEH_SOCIAL_ENCRYPTION_KEY')) missingKeys.BANKRESANEH_SOCIAL_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  if (!names.has('BANKRESANEH_AI_ENCRYPTION_KEY')) missingKeys.BANKRESANEH_AI_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  for (const secret of Object.values(missingKeys)) console.log('::add-mask::' + secret);
  if (Object.keys(missingKeys).length) {
    const secretFile = '/tmp/bankresaneh-pr385-missing-secrets.json';
    fs.writeFileSync(secretFile, JSON.stringify(missingKeys), { mode: 0o600 });
    wrangler(['preview', 'secret', 'bulk', secretFile, '--name', previewName, '--config', 'wrangler.jsonc']);
  }
  console.log('Isolated preview manager already exists; preserving its password and auth pepper.');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'seeded=false\n');
  process.exit(0);
}

const authPepper = randomBytes(32).toString('hex');
const socialEncryptionKey = randomBytes(32).toString('hex');
const aiEncryptionKey = randomBytes(32).toString('hex');
for (const secret of [authPepper, socialEncryptionKey, aiEncryptionKey]) console.log('::add-mask::' + secret);

const secretFile = '/tmp/bankresaneh-pr385-secrets.json';
fs.writeFileSync(secretFile, JSON.stringify({
  BANKRESANEH_AUTH_PEPPER: authPepper,
  BANKRESANEH_SOCIAL_ENCRYPTION_KEY: socialEncryptionKey,
  BANKRESANEH_AI_ENCRYPTION_KEY: aiEncryptionKey,
}), { mode: 0o600 });

wrangler(['preview', 'secret', 'bulk', secretFile, '--name', previewName, '--config', 'wrangler.jsonc']);

const salt = randomBytes(16);
const derivedKey = scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const mac = createHmac('sha256', Buffer.from(authPepper, 'hex')).update(derivedKey).digest('hex');
const saltHex = salt.toString('hex');
const passwordHash = 'scrypt-peppered$32768$8$1$' + saltHex + '$' + mac;
const now = Math.floor(Date.now() / 1000);
const sql = `INSERT OR IGNORE INTO users
  (username, password_hash, role, name, created_at, last_seen, is_active, is_super_admin)
  VALUES ('admin', '${passwordHash}', 'manager', 'Preview Manager', ${now}, 0, 1, 1);`;
const sqlFile = '/tmp/bankresaneh-pr385-seed-admin.sql';
fs.writeFileSync(sqlFile, sql, { mode: 0o600 });
wrangler(['d1', 'execute', databaseName, '--remote', '--file', sqlFile, '--config', 'wrangler.preview-migrations.jsonc']);

console.log('Seeded one isolated preview-only manager account; no Main user or data was copied.');
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'seeded=true\n');
