-- Preserve the source SQLite shows.program_analysis field in central D1.
ALTER TABLE shows ADD COLUMN program_analysis TEXT NOT NULL DEFAULT '';
