CREATE TABLE IF NOT EXISTS ai_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day_utc TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('manager', 'admin')),
  operation TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  total_tokens INTEGER,
  estimated_neurons REAL,
  usage_available INTEGER NOT NULL DEFAULT 0 CHECK (usage_available IN (0, 1)),
  created_at INTEGER NOT NULL,
  provider TEXT NOT NULL DEFAULT 'cloudflare-workers-ai'
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_events_day
  ON ai_usage_events(day_utc, created_at);

CREATE INDEX IF NOT EXISTS idx_ai_usage_events_actor_day
  ON ai_usage_events(user_id, day_utc);

CREATE TABLE IF NOT EXISTS ai_usage_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tracking_started_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO ai_usage_meta (id, tracking_started_at)
VALUES (1, CAST(strftime('%s', 'now') AS INTEGER));
