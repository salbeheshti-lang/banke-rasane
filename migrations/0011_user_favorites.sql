-- Per-user saved programme list. Each account owns its own favorites.
CREATE TABLE IF NOT EXISTS user_favorites (
  user_id INTEGER NOT NULL,
  show_num INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, show_num),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (show_num) REFERENCES shows(num) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_user_favorites_created
  ON user_favorites(user_id, created_at DESC);
