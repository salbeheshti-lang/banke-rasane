-- Support the activity-history user dropdown without scanning the full audit table.
-- The EXISTS query constrains user_id and optionally excludes private developer-contact events.
CREATE INDEX IF NOT EXISTS idx_activity_log_user_action
  ON activity_log(user_id, action);
