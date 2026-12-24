import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';

const db = new Database(':memory:');
try {
  const migrations = [
    '0001_initial.sql',
    '0002_central_import_parity.sql',
    '0003_add_program_analysis.sql',
    '0004_add_login_challenges.sql',
    '0005_media_upload_reservations.sql',
    '0006_social_discovery_rate_limits.sql',
    '0007_smart_assistant_rate_limits.sql',
    '0008_fetch_show_info_rate_limits.sql',
    '0009_program_analysis_rate_limits.sql',
    '0010_program_metadata_dimensions.sql',
    '0011_user_favorites.sql',
    '0012_activity_log_show_creation_index.sql',
    '0013_program_metadata_credits.sql',
    '0014_program_image_classification_rate_limits.sql',
    '0015_media_attributions.sql',
    '0016_ai_usage_events.sql',
    '0017_add_decor_description.sql',
    '0018_add_decor_sources.sql',
    '0019_ai_usage_attempts.sql',
    '0020_decor_source_reviews.sql',
    '0021_ai_provider_usage.sql',
    '0022_decor_form_dimensions.sql',
    '0023_decor_qwen_rate_limits.sql',
    '0024_primary_cover_image.sql',
    '0025_program_text_optimization_rate_limits.sql',
    '0026_ai_provider_usage_and_attempts.sql',
    '0027_activity_log_pagination_indexes.sql',
    '0028_activity_log_user_action_index.sql',
  ];
  for (const migration of migrations) {
    db.exec(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  }

  // Seed one pre-existing active object before 0029 to verify the one-time backfill.
  db.prepare('INSERT INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)')
    .run('legacy-media', 'media/images/legacy.jpg', 'images', 'image/jpeg', 1024, 'a'.repeat(64), 0, 1);
  const mediaUsageMigration = readFileSync(new URL('../migrations/0029_media_storage_usage_counter.sql', import.meta.url), 'utf8');
  db.exec(mediaUsageMigration);
  const mediaUsage = () => Number(db.prepare('SELECT used_bytes FROM media_storage_usage WHERE id = 1').get()?.used_bytes || 0);
  assert.equal(mediaUsage(), 1024, 'migration 0029 must backfill the active-media byte total once');
  db.exec(mediaUsageMigration);
  assert.equal(mediaUsage(), 1024, 'migration 0029 must be idempotent and must not double-count on retry');

  db.prepare('INSERT INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)')
    .run('trigger-media', 'media/images/trigger.jpg', 'images', 'image/jpeg', 2048, 'b'.repeat(64), 0, 2);
  assert.equal(mediaUsage(), 3072, 'active media inserts must increment the storage counter');
  db.prepare('UPDATE media_objects SET size_bytes = 4096 WHERE id = ?').run('trigger-media');
  assert.equal(mediaUsage(), 5120, 'active media size updates must adjust the storage counter');
  db.prepare('UPDATE media_objects SET deleted_at = 123 WHERE id = ?').run('trigger-media');
  assert.equal(mediaUsage(), 1024, 'soft-deleting media must decrement the storage counter');
  db.prepare('UPDATE media_objects SET deleted_at = NULL WHERE id = ?').run('trigger-media');
  assert.equal(mediaUsage(), 5120, 'restoring media must increment the storage counter');
  db.prepare('DELETE FROM media_objects WHERE id = ?').run('trigger-media');
  assert.equal(mediaUsage(), 1024, 'hard-deleting active media must decrement the storage counter');
  db.prepare('DELETE FROM media_objects WHERE id = ?').run('legacy-media');
  assert.equal(mediaUsage(), 0, 'deleting the last active media object must return the counter to zero');

  const mediaQuotaRoutes = [
    'src/app/api/central/v1/media/route.ts',
    'src/app/api/central/v1/profile/avatar/route.ts',
    'src/app/api/central/v1/genres/[id]/file/route.ts',
    'src/app/api/central/v1/media/import-image/route.ts',
    'src/app/api/central/v1/settings/logo/route.ts',
    'src/app/api/genres/[id]/file/route.ts',
  ];
  for (const routePath of mediaQuotaRoutes) {
    const source = readFileSync(new URL('../' + routePath, import.meta.url), 'utf8');
    assert.ok(source.includes('media_storage_usage'), routePath + ' must use the incremental media quota counter');
    assert.doesNotMatch(source, /SUM\(size_bytes\)\s+FROM media_objects/, routePath + ' must not SUM-scan all media_objects during quota checks');
  }

  const columns = (table) => new Set(
    db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
  );
  assert.ok(columns('shows').has('image_updated_at'), 'shows.image_updated_at must exist');
  assert.ok(columns('shows').has('program_analysis'), 'shows.program_analysis must exist');
  assert.ok(columns('shows').has('cover_image'), 'shows.cover_image must persist the selected primary image across both galleries');
  for (const name of ['release_year', 'runtime', 'broadcast_status', 'key_credits', 'decor_summary']) {
    assert.ok(columns('shows').has(name), `shows.${name} must exist after migration 0013`);
  }
  for (const name of ['topic_tags', 'purpose_tags', 'feature_tags']) {
    assert.ok(columns('shows').has(name), `shows.${name} must exist`);
  }
  assert.ok(columns('media_objects').has('show_num'), 'media_objects.show_num must exist');
  const attributionColumns = columns('media_attributions');
  for (const name of ['media_id', 'source_url', 'license_name', 'license_url', 'creator', 'source_date', 'created_by', 'created_at']) {
    assert.ok(attributionColumns.has(name), `media_attributions.${name} must exist after migration 0015`);
  }
  assert.ok(columns('user_favorites').has('user_id'), 'user_favorites must exist');
  const aiUsageColumns = columns('ai_usage_events');
  for (const name of ['day_utc', 'user_id', 'username', 'role', 'operation', 'model', 'prompt_tokens', 'completion_tokens', 'total_tokens', 'estimated_neurons', 'usage_available', 'created_at']) {
    assert.ok(aiUsageColumns.has(name), `ai_usage_events.${name} must exist after migration 0016`);
  }
  assert.ok(aiUsageColumns.has('provider'), 'ai_usage_events.provider must exist after migration 0021');
  const aiAttemptColumns = columns('ai_usage_attempts');
  for (const name of ['day_utc', 'user_id', 'username', 'role', 'operation', 'model', 'outcome', 'provider', 'created_at']) {
    assert.ok(aiAttemptColumns.has(name), `ai_usage_attempts.${name} must exist after migration 0026`);
  }
  const aiUsageIndexes = new Set(db.prepare('PRAGMA index_list(ai_usage_events)').all().map((row) => row.name));
  assert.ok(aiUsageIndexes.has('idx_ai_usage_events_day'), 'daily AI usage must be indexed');
  assert.ok(aiUsageIndexes.has('idx_ai_usage_events_provider_day'), 'provider-specific AI usage must be indexed');
  const aiAttemptIndexes = new Set(db.prepare('PRAGMA index_list(ai_usage_attempts)').all().map((row) => row.name));
  assert.ok(aiAttemptIndexes.has('idx_ai_usage_attempts_provider_day'), 'provider-specific AI attempts must be indexed');
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name));
  assert.ok(tables.has('ai_usage_meta'), 'ai_usage_meta must record when app-level quota tracking begins');
  for (const name of ['image_window_start', 'image_window_count']) {
    assert.ok(columns('program_analysis_rate_limits').has(name), `program_analysis_rate_limits.${name} must exist after migration 0014`);
  }
  const imageRateIndexes = new Set(db.prepare('PRAGMA index_list(program_analysis_rate_limits)').all().map((row) => row.name));
  assert.ok(imageRateIndexes.has('idx_program_analysis_image_rate_window'), 'image classification rate windows must be indexed');

  for (const name of [
    'central_migration_runs', 'central_migration_chunks', 'login_challenges',
    'social_discovery_rate_limits', 'smart_assistant_rate_limits',
    'fetch_show_info_rate_limits', 'program_analysis_rate_limits',
    'program_text_optimization_rate_limits', 'media_upload_reservations',
    'media_attributions',
  ]) assert.ok(tables.has(name), name + ' must exist');

  const reservationColumns = columns('media_upload_reservations');
  for (const name of ['id', 'object_key', 'media_type', 'mime_type', 'size_bytes', 'checksum_sha256', 'created_by', 'created_at', 'expires_at']) {
    assert.ok(reservationColumns.has(name), `media_upload_reservations.${name} must exist`);
  }
  const reservationIndexes = new Set(db.prepare('PRAGMA index_list(media_upload_reservations)').all().map((row) => row.name));
  assert.ok(reservationIndexes.has('idx_media_upload_reservations_expiry'), 'expired B2 reservations must be indexed');
  assert.ok(reservationIndexes.has('idx_media_upload_reservations_user'), 'B2 reservation user history must be indexed');

  const showActivityIndexes = new Set(db.prepare('PRAGMA index_list(activity_log)').all().map((row) => row.name));
  assert.ok(showActivityIndexes.has('idx_activity_log_show_creation'), 'programme creation lookup must have a covering index');
  assert.ok(showActivityIndexes.has('idx_activity_log_created_id'), 'activity pagination must use a stable created_at/id index');
  assert.ok(showActivityIndexes.has('idx_activity_log_action_created_target'), 'activity analytics must filter by action and date without scanning unrelated events');
  assert.ok(showActivityIndexes.has('idx_activity_log_user_action'), 'activity user filter metadata must use indexed user/action existence checks');

  const mediaAuditIndexes = new Set(db.prepare('PRAGMA index_list(media_objects)').all().map((row) => row.name));
  assert.ok(mediaAuditIndexes.has('idx_media_objects_active_created_id'), 'B2 media audit pagination must use an active-media ordering index');
  const mediaAuditPagePlan = db.prepare("EXPLAIN QUERY PLAN SELECT id, object_key, media_type, mime_type, size_bytes, checksum_sha256, show_num, created_at FROM media_objects WHERE deleted_at IS NULL ORDER BY created_at, id LIMIT 11 OFFSET 0").all();
  assert.ok(mediaAuditPagePlan.some((row) => String(row.detail || '').includes('idx_media_objects_active_created_id')), 'B2 media audit pages must use the active-media index rather than count the whole table');
  const mediaAuditRoute = readFileSync(new URL('../src/app/api/central/v1/media/audit/route.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(mediaAuditRoute, /SELECT COUNT\(\*\) AS total FROM media_objects/, 'B2 media audit must not run a full active-media count on every page');

  db.exec("INSERT INTO shows (num, name) VALUES (1, 'One'), (2, 'Two'), (3, 'Three')");
  const metadataDefaults = db.prepare('SELECT release_year, runtime, broadcast_status, key_credits, decor_summary FROM shows WHERE num = 1').get();
  assert.deepEqual(metadataDefaults, { release_year: '', runtime: '', broadcast_status: '', key_credits: '{"cast":[],"directors":[],"hosts":[]}', decor_summary: '' }, 'new metadata columns use safe empty defaults for existing and newly inserted programmes');
  const insertActivity = db.prepare(
    "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (1, 'qa', 'create', 'show', ?, '', ?)"
  );
  insertActivity.run('1', 100);
  insertActivity.run('2', 300);
  insertActivity.run('1', 200);

  const orderingSql = "SELECT s.num FROM shows s ORDER BY COALESCE((SELECT MAX(a.created_at) FROM activity_log a WHERE a.action = 'create' AND a.target_type = 'show' AND a.target_id = CAST(s.num AS TEXT)), 0) DESC, s.num ASC LIMIT ? OFFSET ?";
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + orderingSql).all(100, 0);
  assert.ok(
    plan.some((row) => String(row.detail || '').includes('idx_activity_log_show_creation')),
    'programme ordering must use idx_activity_log_show_creation instead of scanning activity_log for every programme'
  );

  const activityPagePlan = db.prepare('EXPLAIN QUERY PLAN SELECT id, user_id, action, created_at FROM activity_log ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?').all(51, 0);
  assert.ok(activityPagePlan.some((row) => String(row.detail || '').includes('idx_activity_log_created_id')), 'activity page retrieval must use the created_at/id ordering index');

  const viewAnalyticsPlan = db.prepare("EXPLAIN QUERY PLAN SELECT target_id, COUNT(*) FROM activity_log WHERE action = 'view_show' AND created_at >= ? AND created_at <= ? AND target_id <> '' GROUP BY target_id").all(0, 1000);
  assert.ok(viewAnalyticsPlan.some((row) => String(row.detail || '').includes('idx_activity_log_action_created_target')), 'view analytics must use the action/date/target index');

  const activityActionsPlan = db.prepare("EXPLAIN QUERY PLAN SELECT DISTINCT action FROM (SELECT action FROM activity_log ORDER BY created_at DESC, id DESC LIMIT 1000) recent WHERE action IS NOT NULL AND action <> '' ORDER BY action").all();
  assert.ok(activityActionsPlan.some((row) => String(row.detail || '').includes('idx_activity_log_created_id')), 'activity action dropdown must read only the newest 1,000 events through the created_at/id index');

  const activityUserFilterPlan = db.prepare(`EXPLAIN QUERY PLAN SELECT u.id AS userId, u.username, u.name AS userName FROM users u WHERE EXISTS (SELECT 1 FROM activity_log a WHERE a.user_id = u.id AND a.action <> 'developer_contact_sent') ORDER BY userName, u.username`).all();
  assert.ok(activityUserFilterPlan.some((row) => String(row.detail || '').includes('idx_activity_log_user_action')), 'activity user dropdown must use the user/action index instead of scanning all activity rows');
  const ordered = db.prepare(orderingSql).all(100, 0).map((row) => row.num);
  assert.deepEqual(ordered, [2, 1, 3], 'programme ordering must preserve latest-created-first behavior');

  const runColumns = columns('central_migration_runs');
  for (const name of ['migration_id', 'source_counts_json', 'source_manifest_sha256', 'status']) {
    assert.ok(runColumns.has(name), `central_migration_runs.${name} must exist`);
  }
  const chunkColumns = columns('central_migration_chunks');
  for (const name of ['migration_id', 'table_name', 'chunk_number', 'row_count', 'sha256', 'applied_at']) {
    assert.ok(chunkColumns.has(name), `central_migration_chunks.${name} must exist`);
  }

  const textRateColumns = columns('program_text_optimization_rate_limits');
  for (const name of ['user_id', 'window_start', 'window_count']) {
    assert.ok(textRateColumns.has(name), `program_text_optimization_rate_limits.${name} must exist`);
  }
  db.prepare('INSERT INTO program_analysis_rate_limits (user_id, window_start, window_count) VALUES (1, 100, 5)').run();
  db.prepare('INSERT INTO program_text_optimization_rate_limits (user_id, window_start, window_count) VALUES (1, 100, 1)').run();
  assert.equal(db.prepare('SELECT window_count FROM program_text_optimization_rate_limits WHERE user_id = 1').get().window_count, 1,
    'programme analysis rate limits must not consume text optimization attempts');

  const rows = db.prepare('SELECT COUNT(*) AS count FROM shows').get().count;
  assert.equal(rows, 3, 'the test fixture should contain only its three explicitly inserted programme rows');
  process.stdout.write('PASS: D1 migrations are additive and programme creation ordering uses the covering activity_log index.\\n');
} finally {
  db.close();
}
