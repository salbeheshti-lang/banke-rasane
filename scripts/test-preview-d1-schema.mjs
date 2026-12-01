import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Database } from 'bun:sqlite';

const migrationPaths = [
  'worker/migrations/0001_preview_schema.sql',
  'worker/migrations/0002_preview_settings_and_media.sql',
].map(path => resolve(path));

const migrations = migrationPaths.map(path => {
  const sql = readFileSync(path, 'utf8');
  const executableSql = sql.replace(/^\s*--.*$/gm, '').trim();
  assert.ok(executableSql.length > 0, `migration must contain SQL: ${path}`);
  assert.doesNotMatch(executableSql, /(?:^|;)\s*(DROP|DELETE|UPDATE|INSERT|REPLACE)\b/im,
    `migration must remain schema-only and additive: ${path}`);
  return executableSql;
});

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
    users: ['id', 'username', 'password_hash', 'role', 'name', 'created_at', 'last_seen', 'job_title', 'avatar', 'deputy', 'phone', 'must_change_password', 'is_active', 'is_super_admin', 'permissions'],
    sessions: ['token', 'user_id', 'created', 'expires'],
    shows: ['num', 'name', 'category', 'source', 'size', 'viewers', 'style', 'effects', 'layout', 'elements', 'materials', 'colors', 'lighting', 'summary', 'descriptionFa', 'operational_capacity', 'youtube', 'imdb', 'wikipedia', 'socialPost', 'images', 'program_images', 'videos', 'tags', 'is_film', 'country', 'decor_included', 'program_logo_index', 'image_data', 'image_mime', 'image_source'],
    user_suggestions: ['id', 'user_id', 'username', 'message', 'category', 'status', 'admin_note', 'created_at', 'updated_at'],
    activity_log: ['id', 'user_id', 'username', 'action', 'target_type', 'target_id', 'details', 'created_at'],
    custom_genres: ['id', 'name_fa', 'name', 'color', 'description', 'aliases', 'created_by', 'updated_by', 'created_at', 'updated_at', 'is_active'],
    genre_files: ['genre_id', 'file_name', 'mime_type', 'data', 'size', 'updated_by', 'updated_at'],
    app_migrations: ['id', 'applied_at'],
    seeded_shows: ['num'],
    login_rate_limits: ['ip_hash', 'failure_count', 'first_attempt', 'blocked_until'],
    translation_rate_buckets: ['user_id', 'count', 'reset_at'],
    app_settings: ['setting_key', 'value_json', 'updated_at', 'updated_by'],
    media_objects: ['object_key', 'media_type', 'mime_type', 'byte_size', 'sha256', 'show_num', 'created_at', 'created_by'],
  };

  for (const [table, names] of Object.entries(requiredColumns)) {
    const actual = columns(table);
    for (const name of names) assert.ok(actual.has(name), `missing column: ${table}.${name}`);
  }

  assert.ok(!tables.has('sessions_new'), 'sessions_new is a transient migration table, not a persistent schema table');
  const sessionFks = db.query('PRAGMA foreign_key_list(sessions)').all();
  assert.ok(sessionFks.some(fk => fk.table === 'users' && fk.from === 'user_id'), 'sessions must reference users');
  const mediaFks = db.query('PRAGMA foreign_key_list(media_objects)').all();
  assert.ok(mediaFks.some(fk => fk.table === 'shows' && fk.from === 'show_num'), 'media_objects must reference shows');

  const indexes = new Set(db.query("SELECT name FROM sqlite_master WHERE type='index'").all().map(row => row.name));
  for (const name of [
    'idx_login_rate_limits_expiry', 'idx_user_suggestions_created',
    'idx_user_suggestions_status', 'idx_media_objects_show_num',
    'idx_media_objects_created',
  ]) assert.ok(indexes.has(name), `missing index: ${name}`);

  console.log(`Preview D1 schema migrations valid: ${requiredTables.length} tables, required columns, FKs and indexes.`);
} finally {
  db.close();
}
