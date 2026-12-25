-- Private developer-contact inbox: one conversation per sender, with Telegram reply mapping.
CREATE TABLE IF NOT EXISTS developer_contact_threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE,
  username TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS developer_contact_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('user', 'developer')),
  message_text TEXT NOT NULL,
  telegram_chat_id TEXT,
  telegram_message_id INTEGER,
  reply_to_telegram_message_id INTEGER,
  telegram_update_id INTEGER UNIQUE,
  delivery_status TEXT NOT NULL DEFAULT 'sent' CHECK (delivery_status IN ('pending', 'sent', 'failed', 'received')),
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(thread_id) REFERENCES developer_contact_threads(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_developer_contact_messages_thread_created
  ON developer_contact_messages(thread_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_developer_contact_messages_user_unread
  ON developer_contact_messages(user_id, direction, is_read, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_developer_contact_telegram_message
  ON developer_contact_messages(telegram_chat_id, telegram_message_id)
  WHERE telegram_chat_id IS NOT NULL AND telegram_message_id IS NOT NULL;
