import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { buildMigrationManifest } from './migration-manifest.mjs';

const db = new Database(':memory:');
try {
  db.exec(readFileSync(new URL('../../migrations/0001_initial.sql', import.meta.url), 'utf8'));
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'manifest-user', 'do-not-return-this-hash', 'manager')").run();
  db.prepare("INSERT INTO shows (num, name, category) VALUES (1001, 'نمونه', 'آزمایشی')").run();
  db.prepare("INSERT INTO genre_files (genre_id, file_name, mime_type, data, size) VALUES ('g1', 'logo.png', 'image/png', ?, 4)").run(Buffer.from([0, 1, 2, 255]));
  db.prepare("INSERT INTO sessions (token, user_id, created, expires) VALUES ('session-secret', 1, 1, 9999999999)").run();

  const first = buildMigrationManifest(db, { generatedAt: '2026-12-10T00:00:00.000Z' });
  const second = buildMigrationManifest(db, { generatedAt: '2026-12-10T00:00:00.000Z' });
  assert.equal(first.manifestSha256, second.manifestSha256, 'same database state must produce the same digest');
  assert.equal(first.tables.find((table) => table.name === 'shows').rowCount, 1);
  assert.equal(first.tables.find((table) => table.name === 'users').rowCount, 1);
  assert.equal(first.tables.find((table) => table.name === 'genre_files').rowCount, 1);
  assert.equal(first.tables.some((table) => table.name === 'sessions'), false, 'live sessions must not be part of a cutover');
  assert.equal(first.tables.some((table) => /rate_limits|rate_buckets/.test(table.name)), false, 'transient rate-limit state must reset after cutover');
  const serialized = JSON.stringify(first);
  assert.equal(serialized.includes('do-not-return-this-hash'), false, 'password hashes must never be returned');
  assert.equal(serialized.includes('session-secret'), false, 'session tokens must never be returned');
  assert.equal(first.rawRowsIncluded, false);
  assert.equal(first.passwordHashesIncludedInDigestOnly, true);

  db.prepare("UPDATE shows SET name = 'تغییر یافته' WHERE num = 1001").run();
  const changed = buildMigrationManifest(db, { generatedAt: '2026-12-10T00:00:00.000Z' });
  assert.notEqual(first.manifestSha256, changed.manifestSha256, 'any persisted row change must change the manifest digest');

  const apiSource = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const dockerfile = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
  const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.ok(apiSource.includes("pathname === '/api/internal/migration/manifest'"), 'migration manifest route must be registered');
  assert.ok(apiSource.includes("requireRole(req, ['manager'])"), 'manifest route must require the manager role');
  assert.ok(apiSource.includes('BANKRESANEH_MIGRATION_SECRET') && apiSource.includes('timingSafeEqual') && apiSource.includes('expectedBytes.length < 32'), 'manifest route must require a 256-bit server-only secret and constant-time check');
  assert.ok(apiSource.includes('mediaStorage.manifest()'), 'manifest route must include file checksums without file bytes');
  assert.ok(dockerfile.includes('COPY mini-services/api-service/migration-manifest.mjs ./migration-manifest.mjs'), 'Render image must package the manifest module');
  assert.ok(packageJson.build.extraResources[0].filter.includes('migration-manifest.mjs'), 'Windows EXE must package the manifest module');
  process.stdout.write('PASS: migration manifest hashes persisted rows and BLOBs without exposing secrets or session tokens.\n');
} finally {
  db.close();
}
