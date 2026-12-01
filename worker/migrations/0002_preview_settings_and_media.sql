-- BankResaneh Preview D1 schema extension.
-- Additive schema only; no existing rows are changed or deleted.
-- Apply only to the dedicated Preview database after verifying its ID.

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS media_objects (
  object_key TEXT PRIMARY KEY,
  media_type TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  sha256 TEXT NOT NULL DEFAULT '',
  show_num INTEGER,
  created_at INTEGER NOT NULL,
  created_by INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (show_num) REFERENCES shows(num) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_media_objects_show_num
  ON media_objects(show_num);
CREATE INDEX IF NOT EXISTS idx_media_objects_created
  ON media_objects(created_at DESC);
