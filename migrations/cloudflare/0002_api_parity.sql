-- BankResaneh central D1 schema parity migration.
-- Verified against the existing bankresaneh-test D1 database on 2026-12-07.
-- This migration is additive only: it does not delete, rename, or rewrite records.

ALTER TABLE shows
  ADD COLUMN image_updated_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_sessions_user_expires
  ON sessions(user_id, expires);

CREATE INDEX IF NOT EXISTS idx_shows_category_num
  ON shows(category, num);

CREATE INDEX IF NOT EXISTS idx_activity_log_created
  ON activity_log(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_log_user_created
  ON activity_log(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_suggestions_created
  ON user_suggestions(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_suggestions_status_created
  ON user_suggestions(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_media_objects_show
  ON media_objects(show_num, created_at DESC);

-- Durable migration ledger. Import jobs are keyed by a generated migration ID
-- and table/chunk so retries can be idempotent and audited.
CREATE TABLE IF NOT EXISTS central_migration_chunks (
  migration_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  chunk_number INTEGER NOT NULL,
  row_count INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (migration_id, table_name, chunk_number)
);

CREATE TABLE IF NOT EXISTS central_migration_runs (
  migration_id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  source_counts_json TEXT NOT NULL,
  source_manifest_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('prepared','importing','verified','rolled_back')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
