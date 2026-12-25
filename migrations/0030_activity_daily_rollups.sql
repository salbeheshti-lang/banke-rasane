-- Compact the append-heavy activity history into per-day action/user/target buckets.
-- Reports read these rollups instead of repeatedly aggregating every raw activity_log row.
CREATE TABLE IF NOT EXISTS activity_daily_rollups (
  day TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT '',
  user_id INTEGER NOT NULL DEFAULT 0,
  target_id TEXT NOT NULL DEFAULT '',
  event_count INTEGER NOT NULL DEFAULT 0 CHECK (event_count >= 0),
  PRIMARY KEY (day, action, user_id, target_id)
) WITHOUT ROWID;

-- One-time backfill. INSERT OR IGNORE keeps a manual retry from double-counting.
INSERT OR IGNORE INTO activity_daily_rollups (day, action, user_id, target_id, event_count)
SELECT
  date(created_at, 'unixepoch'),
  COALESCE(action, ''),
  COALESCE(user_id, 0),
  COALESCE(target_id, ''),
  COUNT(*)
FROM activity_log
GROUP BY date(created_at, 'unixepoch'), COALESCE(action, ''), COALESCE(user_id, 0), COALESCE(target_id, '');

CREATE INDEX IF NOT EXISTS idx_activity_daily_rollups_day_action
  ON activity_daily_rollups(day, action);
CREATE INDEX IF NOT EXISTS idx_activity_daily_rollups_day_user
  ON activity_daily_rollups(day, user_id);
CREATE INDEX IF NOT EXISTS idx_activity_daily_rollups_day_action_target
  ON activity_daily_rollups(day, action, target_id);

CREATE TRIGGER IF NOT EXISTS activity_daily_rollups_insert
AFTER INSERT ON activity_log
BEGIN
  INSERT INTO activity_daily_rollups (day, action, user_id, target_id, event_count)
  VALUES (
    date(NEW.created_at, 'unixepoch'),
    COALESCE(NEW.action, ''),
    COALESCE(NEW.user_id, 0),
    COALESCE(NEW.target_id, ''),
    1
  )
  ON CONFLICT(day, action, user_id, target_id)
  DO UPDATE SET event_count = event_count + 1;
END;

CREATE TRIGGER IF NOT EXISTS activity_daily_rollups_delete
AFTER DELETE ON activity_log
BEGIN
  UPDATE activity_daily_rollups
     SET event_count = event_count - 1
   WHERE day = date(OLD.created_at, 'unixepoch')
     AND action = COALESCE(OLD.action, '')
     AND user_id = COALESCE(OLD.user_id, 0)
     AND target_id = COALESCE(OLD.target_id, '');
  DELETE FROM activity_daily_rollups
   WHERE day = date(OLD.created_at, 'unixepoch')
     AND action = COALESCE(OLD.action, '')
     AND user_id = COALESCE(OLD.user_id, 0)
     AND target_id = COALESCE(OLD.target_id, '')
     AND event_count <= 0;
END;

-- Social publishing updates its audit row from *_attempt to success/failed.
-- Keep the aggregate exact when an existing activity row changes dimensions.
CREATE TRIGGER IF NOT EXISTS activity_daily_rollups_update
AFTER UPDATE OF created_at, action, user_id, target_id ON activity_log
BEGIN
  UPDATE activity_daily_rollups
     SET event_count = event_count - 1
   WHERE day = date(OLD.created_at, 'unixepoch')
     AND action = COALESCE(OLD.action, '')
     AND user_id = COALESCE(OLD.user_id, 0)
     AND target_id = COALESCE(OLD.target_id, '');
  DELETE FROM activity_daily_rollups
   WHERE day = date(OLD.created_at, 'unixepoch')
     AND action = COALESCE(OLD.action, '')
     AND user_id = COALESCE(OLD.user_id, 0)
     AND target_id = COALESCE(OLD.target_id, '')
     AND event_count <= 0;
  INSERT INTO activity_daily_rollups (day, action, user_id, target_id, event_count)
  VALUES (
    date(NEW.created_at, 'unixepoch'),
    COALESCE(NEW.action, ''),
    COALESCE(NEW.user_id, 0),
    COALESCE(NEW.target_id, ''),
    1
  )
  ON CONFLICT(day, action, user_id, target_id)
  DO UPDATE SET event_count = event_count + 1;
END;
