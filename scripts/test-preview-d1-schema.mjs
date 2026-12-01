import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Database } from 'bun:sqlite';

const migrationPath = resolve('worker/migrations/0001_preview_schema.sql');
const sql = readFileSync(migrationPath, 'utf8');
const executableSql = sql.replace(/^\s*--.*$/gm, '').trim();
assert.ok(executableSql.length > 0, 'migration must contain SQL');
assert.doesNotMatch(executableSql, /\b(DROP|DELETE|UPDATE|INSERT|REPLACE)\b/i,
  'baseline migration must remain schema-only and additive');

const db = new Database(':memory:');
try {
  for (const sql of migrations) db.exec(sql);
  const tables = new Set(db.query("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const requiredTables = [
    'users', 'sessions', 'login_rate_limits', 'shows', 'user_suggestions',
    'activity_log', 'custom_genres', 'genre_files', 'app_migrations',
    'seeded_shows', 'translation_rate_buckets', 'app_settings', 'media_objects',
  ];
  for (const table of requiredTables) assert.ok(tables.has(table), `missing table: ${table}`);

  const columns = table => new Set(db.query(`PRAGMA table_info(${table})`).all().map(row => row.name));
  const requiredColumns = {
    users: ['username', 'password_hash', 'role', 'is_active', 'is_super_admin', 'permissions', 'must_change_password'],
    sessions: ['token', 'user_id', 'created', 'expires'],
    shows: ['num', 'name', 'descriptionFa', 'operational_capacity', 'images', 'program_images', 'videos', 'program_logo_index', 'image_data', 'image_mime', 'image_source', 'is_film', 'tags', 'country', 'decor_included'],
    custom_genres: ['aliases', 'is_active'],
    genre_files: ['data', 'mime_type', 'size'],
    translation_rate_buckets: ['user_id', 'count', 'reset_at'],
  };
  requiredColumns.shows = ['num', 'name', 'category', 'source', 'size', 'viewers', 'style', 'effects', 'layout', 'elements', 'materials', 'colors', 'lighting', 'summary', 'descriptionFa', 'operational_capacity', 'youtube', 'imdb', 'wikipedia', 'socialPost', 'images', 'program_images', 'videos', 'tags', 'is_film', 'country', 'decor_included', 'program_logo_index', 'image_data', 'image_mime', 'image_source'];
  requiredColumns.users = ['id', 'username', 'password_hash', 'role', 'name', 'created_at', 'last_seen', 'job_title', 'avatar', 'deputy', 'phone', 'must_change_password', 'is_active', 'is_super_admin', 'permissions'];
  requiredColumns.user_suggestions = ['id', 'user_id', 'username', 'message', 'category', 'status', 'admin_note', 'created_at', 'updated_at'];
  requiredColumns.activity_log = ['id', 'user_id', 'username', 'action', 'target_type', 'target_id', 'details', 'created_at'];
  requiredColumns.custom_genres = ['id', 'name_fa', 'name', 'color', 'description', 'aliases', 'created_by', 'updated_by', 'created_at', 'updated_at', 'is_active'];
  requiredColumns.genre_files = ['genre_id', 'file_name', 'mime_type', 'data', 'size', 'updated_by', 'updated_at'];
  requiredColumns.app_migrations = ['id', 'applied_at'];
  requiredColumns.seeded_shows = ['num'];
  requiredColumns.login_rate_limits = ['ip_hash', 'failure_count', 'first_attempt', 'blocked_until'];
  for (const [table, names] of Object.entries(requiredColumns)) {
    const actual = columns(table);
    for (const name of names) assert.ok(actual.has(name), `missing column: ${table}.${name}`);
  }

  assert.ok(!tables.has('sessions_new'), 'sessions_new is a transient migration table, not a persistent schema table');
  const mediaColumns = columns('media_objects');
  for (const name of ['object_key', 'media_type', 'mime_type', 'byte_size', 'sha256', 'show_num', 'created_at', 'created_by']) {
    assert.ok(mediaColumns.has(name), `missing column: media_objects.${name}`);
  }
  const settingsColumns = columns('app_settings');
  for (const name of ['setting_key', 'value_json', 'updated_at', 'updated_by']) {
    assert.ok(settingsColumns.has(name), `missing column: app_settings.${name}`);
  }
  const sessionFks = db.query('PRAGMA foreign_key_list(sessions)').all();
  assert.ok(sessionFks.some(fk => fk.table === 'users' && fk.from === 'user_id'), 'sessions must reference users');
  const mediaFks = db.query('PRAGMA foreign_key_list(media_objects)').all();
  assert.ok(mediaFks.some(fk => fk.table === 'shows' && fk.from === 'show_num'), 'media_objects must reference shows');
  const indexes = new Set(db.query("SELECT name FROM sqlite_master WHERE type='index'").all().map(row => row.name));
  for (const name of ['idx_login_rate_limits_expiry', 'idx_user_suggestions_created', 'idx_user_suggestions_status', 'idx_media_objects_show_num', 'idx_media_objects_created']) {
    assert.ok(indexes.has(name), `missing index: ${name}`);
  }
  console.log(`Preview D1 schema baseline valid: ${requiredTables.length} tables, required columns, FK and indexes.`);
} finally {
  db.close();
}
