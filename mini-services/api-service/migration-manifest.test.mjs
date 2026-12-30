import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { buildMigrationManifest, buildMigrationTableChunk } from './migration-manifest.mjs';

const db = new Database(':memory:');
try {
  db.exec(readFileSync(new URL('../../migrations/0001_initial.sql', import.meta.url), 'utf8'));
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'manifest-user', 'do-not-return-this-hash', 'manager')").run();
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (2, 'legacy-publisher', 'unused', 'admin')").run();
  db.prepare('INSERT INTO social_official_publishers (user_id, designated_by, created_at) VALUES (2, 1, 100)').run();
  db.exec(readFileSync(new URL('../../migrations/0027_social_publish_permissions.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../migrations/0028_social_official_bot_credentials.sql', import.meta.url), 'utf8'));
  db.prepare("INSERT INTO shows (num, name, category) VALUES (1001, 'نمونه', 'آزمایشی')").run();
  db.prepare("INSERT INTO genre_files (genre_id, file_name, mime_type, data, size) VALUES ('g1', 'logo.png', 'image/png', ?, 4)").run(Buffer.from([0, 1, 2, 255]));
  db.prepare("INSERT INTO sessions (token, user_id, created, expires) VALUES ('session-secret', 1, 1, 9999999999)").run();

  const first = buildMigrationManifest(db, { generatedAt: '2026-12-10T00:00:00.000Z' });
  const showChunk = buildMigrationTableChunk(db, 'shows', 0, 25);
  const genreChunk = buildMigrationTableChunk(db, 'genre_files', 0, 25);
  assert.equal(showChunk.sourceChunkSha256, first.tables.find((table) => table.name === 'shows').sha256, 'one complete chunk must match the source table digest');
  assert.equal(genreChunk.sourceChunkSha256, first.tables.find((table) => table.name === 'genre_files').sha256, 'BLOB chunk digest must match the source table digest');
  assert.deepEqual(genreChunk.rows[0].data, { __bankresaneh_blob_base64: Buffer.from([0, 1, 2, 255]).toString('base64') }, 'BLOB data must be encoded safely for transport');
  const second = buildMigrationManifest(db, { generatedAt: '2026-12-10T00:00:00.000Z' });
  assert.equal(first.manifestSha256, second.manifestSha256, 'same database state must produce the same digest');
  assert.equal(first.tables.find((table) => table.name === 'shows').rowCount, 1);
  assert.equal(first.tables.find((table) => table.name === 'users').rowCount, 2, 'legacy publisher fixture account is part of the migration manifest');
  assert.equal(first.tables.find((table) => table.name === 'genre_files').rowCount, 1);
  assert.equal(first.tables.find((table) => table.name === 'social_publish_permissions').rowCount, 1, 'legacy official-publisher grants must migrate into the unified permission table');
  assert.deepEqual(db.prepare("SELECT user_id, destination FROM social_publish_permissions").all(), [{ user_id: 2, destination: 'official' }], 'existing official grants must be preserved as explicit official-channel permissions');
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
  assert.ok(apiSource.includes('BANKRESANEH_D1_IMPORT_SECRET') && apiSource.includes('timingSafeEqual') && apiSource.includes('expectedBytes.length < 32'), 'migration bridge must require a 256-bit server-only secret and constant-time check');
  assert.ok(apiSource.includes("pathname === '/api/internal/migration/table'") && apiSource.includes('buildMigrationTableChunk'), 'migration bridge must expose bounded allowlisted table chunks');
  const tableRouteStart = apiSource.indexOf("pathname === '/api/internal/migration/table'");
  const tableRouteEnd = apiSource.indexOf("if (pathname === '/api/rate-limit/translate'", tableRouteStart);
  const tableRouteSource = apiSource.slice(tableRouteStart, tableRouteEnd);
  assert.ok(tableRouteSource.includes('LEGACY_MEDIA_REQUIRES_EXPLICIT_MIGRATION'), 'legacy image BLOBs must be reported for a separate explicit migration action');
  assert.equal(tableRouteSource.includes('mediaStorage.store('), false, 'GET table export must never write media objects');
  assert.ok(apiSource.includes('mediaStorage.manifest()'), 'manifest route must include file checksums without file bytes');
  assert.ok(dockerfile.includes('COPY mini-services/api-service/migration-manifest.mjs ./migration-manifest.mjs'), 'Render image must package the manifest module');
  assert.ok(packageJson.build.extraResources[0].filter.includes('migration-manifest.mjs'), 'Windows EXE must package the manifest module');
  process.stdout.write('PASS: migration manifest hashes persisted rows and BLOBs without exposing secrets or session tokens.\n');
} finally {
  db.close();
}
