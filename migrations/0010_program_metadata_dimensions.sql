-- Add independent multi-value metadata dimensions without changing archive categories.
-- Existing format remains the single-valued primary programme structure.
ALTER TABLE shows ADD COLUMN topic_tags TEXT NOT NULL DEFAULT '[]';
ALTER TABLE shows ADD COLUMN purpose_tags TEXT NOT NULL DEFAULT '[]';
ALTER TABLE shows ADD COLUMN feature_tags TEXT NOT NULL DEFAULT '[]';
