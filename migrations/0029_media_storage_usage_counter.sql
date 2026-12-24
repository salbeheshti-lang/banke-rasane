-- Maintain the active-media byte total incrementally instead of SUM-scanning
-- every media_objects row on each upload/reservation request.
CREATE TABLE IF NOT EXISTS media_storage_usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- One-time backfill for media already present when this migration is applied.
INSERT OR IGNORE INTO media_storage_usage (id, used_bytes, updated_at)
VALUES (
  1,
  (SELECT COALESCE(SUM(size_bytes), 0) FROM media_objects WHERE deleted_at IS NULL),
  CAST(strftime('%s', 'now') AS INTEGER)
);

CREATE TRIGGER IF NOT EXISTS media_objects_storage_usage_insert
AFTER INSERT ON media_objects
WHEN NEW.deleted_at IS NULL
BEGIN
  UPDATE media_storage_usage
  SET used_bytes = used_bytes + NEW.size_bytes,
      updated_at = CAST(strftime('%s', 'now') AS INTEGER)
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS media_objects_storage_usage_update
AFTER UPDATE OF size_bytes, deleted_at ON media_objects
BEGIN
  UPDATE media_storage_usage
  SET used_bytes = MAX(
        0,
        used_bytes
        - CASE WHEN OLD.deleted_at IS NULL THEN OLD.size_bytes ELSE 0 END
        + CASE WHEN NEW.deleted_at IS NULL THEN NEW.size_bytes ELSE 0 END
      ),
      updated_at = CAST(strftime('%s', 'now') AS INTEGER)
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS media_objects_storage_usage_delete
AFTER DELETE ON media_objects
WHEN OLD.deleted_at IS NULL
BEGIN
  UPDATE media_storage_usage
  SET used_bytes = MAX(0, used_bytes - OLD.size_bytes),
      updated_at = CAST(strftime('%s', 'now') AS INTEGER)
  WHERE id = 1;
END;
