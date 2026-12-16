-- Support the programme archive's latest-created ordering without rescanning activity_log per programme.
CREATE INDEX IF NOT EXISTS idx_activity_log_show_creation
  ON activity_log(action, target_type, target_id, created_at DESC);
