-- Structured programme identity metadata. Existing rows receive safe empty defaults.
ALTER TABLE shows ADD COLUMN release_year TEXT NOT NULL DEFAULT '';
ALTER TABLE shows ADD COLUMN runtime TEXT NOT NULL DEFAULT '';
ALTER TABLE shows ADD COLUMN broadcast_status TEXT NOT NULL DEFAULT '';
ALTER TABLE shows ADD COLUMN key_credits TEXT NOT NULL DEFAULT '{"cast":[],"directors":[],"hosts":[]}';
ALTER TABLE shows ADD COLUMN decor_summary TEXT NOT NULL DEFAULT '';
