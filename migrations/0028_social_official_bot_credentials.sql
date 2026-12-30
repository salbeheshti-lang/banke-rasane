-- Keep the organisation bot credential separate from every user's personal bot.
CREATE TABLE IF NOT EXISTS social_official_bot_credentials (
  platform TEXT PRIMARY KEY CHECK(platform IN ('telegram', 'bale')),
  chat_id TEXT NOT NULL,
  token_ciphertext TEXT NOT NULL,
  token_iv TEXT NOT NULL,
  token_auth_tag TEXT NOT NULL,
  token_fingerprint TEXT NOT NULL,
  updated_by INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
