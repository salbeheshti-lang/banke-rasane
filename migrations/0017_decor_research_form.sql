-- Additive décor research fields; existing legacy columns remain untouched.
ALTER TABLE shows ADD COLUMN decor_description TEXT NOT NULL DEFAULT '';
ALTER TABLE shows ADD COLUMN decor_sources TEXT NOT NULL DEFAULT '[]';
ALTER TABLE shows ADD COLUMN space_type TEXT NOT NULL DEFAULT '';
ALTER TABLE shows ADD COLUMN color_mood TEXT NOT NULL DEFAULT '';
