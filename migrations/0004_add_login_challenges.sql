-- One-time, short-lived challenges for password proof against existing D1 password verifiers.
CREATE TABLE IF NOT EXISTS login_challenges (
  challenge_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_login_challenges_expiry ON login_challenges(expires_at);
CREATE INDEX IF NOT EXISTS idx_login_challenges_ip_expiry ON login_challenges(ip_hash, expires_at);
