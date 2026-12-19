-- Reserve media quota before issuing direct-to-B2 upload URLs.
-- Expired reservations are ignored by quota checks and can be cleaned up later.
CREATE TABLE IF NOT EXISTS media_upload_reservations (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  checksum_sha256 TEXT NOT NULL,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_upload_reservations_expiry
  ON media_upload_reservations(expires_at);
CREATE INDEX IF NOT EXISTS idx_media_upload_reservations_user
  ON media_upload_reservations(created_by, created_at);
