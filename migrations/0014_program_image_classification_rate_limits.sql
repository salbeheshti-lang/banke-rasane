ALTER TABLE program_analysis_rate_limits
  ADD COLUMN image_window_start INTEGER NOT NULL DEFAULT 0;
ALTER TABLE program_analysis_rate_limits
  ADD COLUMN image_window_count INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_program_analysis_image_rate_window
  ON program_analysis_rate_limits(image_window_start, image_window_count);
