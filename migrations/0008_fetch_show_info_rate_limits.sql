CREATE TABLE IF NOT EXISTS fetch_show_info_rate_limits (
  user_id INTEGER PRIMARY KEY,
  window_start INTEGER NOT NULL DEFAULT 0,
  window_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_fetch_show_info_rate_window
  ON fetch_show_info_rate_limits(window_start, window_count);
