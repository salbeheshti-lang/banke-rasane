CREATE TABLE IF NOT EXISTS program_text_optimization_rate_limits (
  user_id INTEGER PRIMARY KEY,
  window_start INTEGER NOT NULL DEFAULT 0,
  window_count INTEGER NOT NULL DEFAULT 0
);
