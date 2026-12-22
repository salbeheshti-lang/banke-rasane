ALTER TABLE ai_usage_events
  ADD COLUMN provider TEXT NOT NULL DEFAULT 'cloudflare-workers-ai';

CREATE INDEX IF NOT EXISTS idx_ai_usage_events_provider_day
  ON ai_usage_events(provider, day_utc, created_at);
