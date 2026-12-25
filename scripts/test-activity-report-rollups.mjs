import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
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
    '0029_developer_contact_inbox.sql',
  ];
  for (const migration of migrations) db.exec(read('migrations/' + migration));

  const day = Math.floor(Date.UTC(2026, 11, 25) / 1000);
  const insert = db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id'
  );
  insert.run(11, 'qa11', 'view_show', 'show', '7', 'legacy-1', day);
  insert.run(11, 'qa11', 'view_show', 'show', '7', 'legacy-2', day + 10);
  insert.run(12, 'qa12', 'view_show', 'show', '7', 'legacy-3', day + 20);
  const exportRow = insert.get(11, 'qa11', 'export_pdf', 'show', '7', 'legacy-export', day + 30);
  const mutableRow = insert.get(11, 'qa11', 'publish_social_post_attempt', 'show', '7', 'will-update', day + 40);

  const migration = read('migrations/0030_activity_daily_rollups.sql');
  db.exec(migration);
  const rollupCount = (action) => Number(db.prepare(
    'SELECT COALESCE(SUM(event_count), 0) AS total FROM activity_daily_rollups WHERE day = ? AND action = ?'
  ).get('2026-12-25', action).total);
  const viewCount = () => rollupCount('view_show');

  assert.equal(viewCount(), 3, 'migration backfill must aggregate historical view events');
  assert.equal(rollupCount('export_pdf'), 1, 'migration backfill must aggregate historical exports');
  assert.equal(Number(db.prepare(
    'SELECT COUNT(DISTINCT user_id) AS total FROM activity_daily_rollups WHERE day = ? AND user_id > 0'
  ).get('2026-12-25').total), 2, 'daily active users must be derivable from the rollup');

  db.exec(migration);
  assert.equal(viewCount(), 3, 'reapplying the migration must not double-count historical rows');

  insert.run(13, 'qa13', 'view_show', 'show', '7', 'new-view', day + 50);
  assert.equal(viewCount(), 4, 'new activity rows must increment rollups');
  db.prepare("UPDATE activity_log SET action = 'publish_social_post' WHERE id = ?").run(mutableRow.id);
  assert.equal(rollupCount('publish_social_post_attempt'), 0, 'updated audit actions must be removed from the old bucket');
  assert.equal(rollupCount('publish_social_post'), 1, 'updated audit actions must be added to the new bucket');
  db.prepare('DELETE FROM activity_log WHERE id = ?').run(exportRow.id);
  assert.equal(rollupCount('export_pdf'), 0, 'deleted activity rows must decrement rollups');

  const indexes = new Set(db.prepare('PRAGMA index_list(activity_daily_rollups)').all().map(row => row.name));
  assert.ok(indexes.has('idx_activity_daily_rollups_day_action'));
  assert.ok(indexes.has('idx_activity_daily_rollups_day_user'));
  assert.ok(indexes.has('idx_activity_daily_rollups_day_action_target'));

  const route = read('src/app/api/central/v1/analytics/report/route.ts');
  assert.match(route, /activity_daily_rollups/);
  assert.doesNotMatch(route, /FROM activity_log/i, 'analytics reports must not scan the raw activity history');

  console.log('PASS: activity report rollups backfill once and remain correct for inserts, updates and deletes.');
} finally {
  db.close();
}
