-- Additive D1 parity and resumable archive-import foundation.
-- Safe on the currently empty main and QA D1 databases; preserves all existing rows.
-- This migration does not import or mutate application data.

ALTER TABLE shows
  ADD COLUMN image_updated_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE media_objects
  ADD COLUMN show_num INTEGER;

CREATE INDEX IF NOT EXISTS idx_media_objects_show
  ON media_objects(show_num, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_log_user_created
  ON activity_log(user_id, created_at DESC);

-- Import run manifest. A run is marked verified only after source/destination
-- counts and SHA-256 manifests have been compared by the migration controller.
CREATE TABLE IF NOT EXISTS central_migration_runs (
  migration_id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  source_counts_json TEXT NOT NULL,
  source_manifest_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('prepared', 'importing', 'verified', 'rolled_back')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Idempotency ledger for bounded, retryable table chunks.
CREATE TABLE IF NOT EXISTS central_migration_chunks (
  migration_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  chunk_number INTEGER NOT NULL,
  row_count INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (migration_id, table_name, chunk_number),
  FOREIGN KEY (migration_id) REFERENCES central_migration_runs(migration_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_central_migration_runs_status
  ON central_migration_runs(status, updated_at DESC);
