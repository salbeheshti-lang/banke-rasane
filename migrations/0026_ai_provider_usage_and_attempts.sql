ALTER TABLE ai_usage_events
  ADD COLUMN provider TEXT NOT NULL DEFAULT 'cloudflare-workers-ai';

CREATE INDEX IF NOT EXISTS idx_ai_usage_events_provider_day
  ON ai_usage_events(provider, day_utc, created_at);

CREATE TABLE IF NOT EXISTS ai_usage_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day_utc TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('manager', 'admin')),
  provider TEXT NOT NULL,
  operation TEXT NOT NULL,
  model TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failed')),
  http_status INTEGER,
  error_code TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_attempts_day
  ON ai_usage_attempts(day_utc, created_at);

CREATE INDEX IF NOT EXISTS idx_ai_usage_attempts_actor_day
  ON ai_usage_attempts(user_id, day_utc);
