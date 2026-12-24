-- Keep activity history pagination and action/date analytics on compact indexes.
-- The activity feed no longer runs a full COUNT(*) for every page request.
CREATE INDEX IF NOT EXISTS idx_activity_log_created_id
  ON activity_log(created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_activity_log_action_created_target
  ON activity_log(action, created_at DESC, target_id);

-- The manager-only B2 audit pages active media objects in created_at/id order.
-- A partial index avoids rescanning deleted media and supports the audit count/page query.
CREATE INDEX IF NOT EXISTS idx_media_objects_active_created_id
  ON media_objects(created_at, id) WHERE deleted_at IS NULL;
