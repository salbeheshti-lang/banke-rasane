-- Owner-managed, independent permissions for personal and official social publishing.
CREATE TABLE IF NOT EXISTS social_publish_permissions (
  user_id INTEGER NOT NULL,
  destination TEXT NOT NULL CHECK(destination IN ('personal', 'official')),
  designated_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, destination)
);

-- Preserve every existing official-publisher assignment during the transition.
INSERT OR IGNORE INTO social_publish_permissions (user_id, destination, designated_by, created_at)
SELECT user_id, 'official', designated_by, created_at FROM social_official_publishers;

INSERT OR IGNORE INTO app_settings (setting_key, setting_json, updated_by, updated_at)
VALUES ('social_publish_permissions_migrated_v1', '{"completed":true}', 0, unixepoch());
