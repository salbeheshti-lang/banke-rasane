import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';

const db = new Database(':memory:');
try {
  db.exec(readFileSync(new URL('../migrations/0001_initial.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0002_central_import_parity.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0003_add_program_analysis.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0004_add_login_challenges.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0005_media_upload_reservations.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0006_social_discovery_rate_limits.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0007_smart_assistant_rate_limits.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0008_fetch_show_info_rate_limits.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0009_program_analysis_rate_limits.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0010_program_metadata_dimensions.sql', import.meta.url), 'utf8'));

  const columns = (table) => new Set(
    db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
  );
  assert.ok(columns('shows').has('image_updated_at'), 'shows.image_updated_at must exist');
  assert.ok(columns('shows').has('program_analysis'), 'shows.program_analysis must exist');
  for (const name of ['topic_tags', 'purpose_tags', 'feature_tags']) {
    assert.ok(columns('shows').has(name), `shows.${name} must exist`);
  }
  assert.ok(columns('media_objects').has('show_num'), 'media_objects.show_num must exist');

  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name)
  );
  assert.ok(tables.has('central_migration_runs'), 'migration run ledger must exist');
  assert.ok(tables.has('central_migration_chunks'), 'chunk idempotency ledger must exist');
  assert.ok(tables.has('login_challenges'), 'one-time central login challenges must exist');
  assert.ok(tables.has('social_discovery_rate_limits'), 'social channel discovery rate limits must exist');
  assert.ok(tables.has('smart_assistant_rate_limits'), 'Smart Assistant rate limits must exist');
  assert.ok(tables.has('fetch_show_info_rate_limits'), 'metadata import rate limits must exist');
  assert.ok(tables.has('program_analysis_rate_limits'), 'narrative programme analysis rate limits must exist');
  assert.ok(tables.has('media_upload_reservations'), 'B2 upload quota reservations must exist');
  const reservationColumns = columns('media_upload_reservations');
  for (const name of ['id', 'object_key', 'media_type', 'mime_type', 'size_bytes', 'checksum_sha256', 'created_by', 'created_at', 'expires_at']) {
    assert.ok(reservationColumns.has(name), `media_upload_reservations.${name} must exist`);
  }
  const reservationIndexes = new Set(db.prepare('PRAGMA index_list(media_upload_reservations)').all().map((row) => row.name));
  assert.ok(reservationIndexes.has('idx_media_upload_reservations_expiry'), 'expired B2 reservations must be indexed');
  assert.ok(reservationIndexes.has('idx_media_upload_reservations_user'), 'B2 reservation user history must be indexed');

  const runColumns = columns('central_migration_runs');
  for (const name of ['migration_id', 'source_counts_json', 'source_manifest_sha256', 'status']) {
    assert.ok(runColumns.has(name), `central_migration_runs.${name} must exist`);
  }
  const chunkColumns = columns('central_migration_chunks');
  for (const name of ['migration_id', 'table_name', 'chunk_number', 'row_count', 'sha256', 'applied_at']) {
    assert.ok(chunkColumns.has(name), `central_migration_chunks.${name} must exist`);
  }

  const rows = db.prepare('SELECT COUNT(*) AS count FROM shows').get().count;
  assert.equal(rows, 0, 'schema migrations must not seed or import application rows');
  process.stdout.write('PASS: D1 parity/import ledger migrations are additive and leave application tables empty.\n');
} finally {
  db.close();
}
