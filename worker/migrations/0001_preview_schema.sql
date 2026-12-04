-- BankResaneh Preview D1 schema baseline.
-- Additive schema only: no user/archive rows are inserted, updated, or deleted.
-- Apply ONLY to a dedicated Preview D1 database after verifying its database_id.
-- Do not apply to the legacy production binding in worker/wrangler.toml.

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer',
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  last_seen INTEGER NOT NULL DEFAULT 0,
  job_title TEXT NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT '',
  deputy TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  must_change_password INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_super_admin INTEGER NOT NULL DEFAULT 0,
  permissions TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS login_rate_limits (
  ip_hash TEXT PRIMARY KEY,
  failure_count INTEGER NOT NULL DEFAULT 0,
  first_attempt INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS shows (
  num INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  size TEXT NOT NULL DEFAULT '',
  viewers TEXT NOT NULL DEFAULT '',
  style TEXT NOT NULL DEFAULT '',
  effects TEXT NOT NULL DEFAULT '',
  layout TEXT NOT NULL DEFAULT '',
  elements TEXT NOT NULL DEFAULT '',
  materials TEXT NOT NULL DEFAULT '',
  colors TEXT NOT NULL DEFAULT '',
  lighting TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  descriptionFa TEXT NOT NULL DEFAULT '',
  operational_capacity TEXT NOT NULL DEFAULT '',
  youtube TEXT NOT NULL DEFAULT '',
  imdb TEXT NOT NULL DEFAULT '',
  wikipedia TEXT NOT NULL DEFAULT '',
  socialPost TEXT NOT NULL DEFAULT '',
  images TEXT NOT NULL DEFAULT '[]',
  program_images TEXT NOT NULL DEFAULT '[]',
  videos TEXT NOT NULL DEFAULT '[]',
  program_logo_index INTEGER NOT NULL DEFAULT -1,
  image_data BLOB,
  image_mime TEXT NOT NULL DEFAULT 'image/jpeg',
  image_source TEXT NOT NULL DEFAULT '',
  is_film INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',
  country TEXT NOT NULL DEFAULT '',
  decor_included INTEGER
);

CREATE TABLE IF NOT EXISTS user_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'پیشنهاد',
  status TEXT NOT NULL DEFAULT 'new',
  admin_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS custom_genres (
  id TEXT PRIMARY KEY,
  name_fa TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#0d7c4a',
  description TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  created_by INTEGER NOT NULL DEFAULT 0,
  updated_by INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS genre_files (
  genre_id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  data BLOB NOT NULL,
  size INTEGER NOT NULL,
  updated_by INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS app_migrations (
  id TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS seeded_shows (
  num INTEGER PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS translation_rate_buckets (
  user_id INTEGER PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_login_rate_limits_expiry
  ON login_rate_limits(blocked_until, first_attempt);
CREATE INDEX IF NOT EXISTS idx_user_suggestions_created
  ON user_suggestions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_suggestions_status
  ON user_suggestions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id
  ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_activity_log_created
  ON activity_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shows_category
  ON shows(category);
