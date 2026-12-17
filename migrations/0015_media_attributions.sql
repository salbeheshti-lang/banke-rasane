CREATE TABLE IF NOT EXISTS media_attributions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_id TEXT NOT NULL,
  source_url TEXT NOT NULL,
  license_name TEXT NOT NULL,
  license_url TEXT NOT NULL DEFAULT '',
  creator TEXT NOT NULL DEFAULT '',
  source_date TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE(media_id, source_url),
  FOREIGN KEY(media_id) REFERENCES media_objects(id)
);

CREATE INDEX IF NOT EXISTS idx_media_attributions_media
  ON media_attributions(media_id);
