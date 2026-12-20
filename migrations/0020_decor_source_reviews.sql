CREATE TABLE IF NOT EXISTS decor_source_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  show_name TEXT NOT NULL,
  source_url TEXT NOT NULL,
  source_domain TEXT NOT NULL DEFAULT '',
  source_title TEXT NOT NULL DEFAULT '',
  rejection_reason TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL CHECK (decision IN ('approved_for_recheck', 'rejected')),
  reviewed_by_user_id INTEGER NOT NULL,
  reviewed_by_username TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  UNIQUE(show_name, source_url)
);

CREATE INDEX IF NOT EXISTS idx_decor_source_reviews_show
  ON decor_source_reviews(show_name, reviewed_at DESC);
