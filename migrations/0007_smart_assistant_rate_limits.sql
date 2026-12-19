CREATE TABLE IF NOT EXISTS smart_assistant_rate_limits (
  user_id INTEGER PRIMARY KEY,
  window_start INTEGER NOT NULL DEFAULT 0,
  window_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_smart_assistant_rate_window
  ON smart_assistant_rate_limits(window_start, window_count);
