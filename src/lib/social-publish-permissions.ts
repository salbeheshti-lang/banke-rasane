import type { CentralUser } from '@/lib/central-d1';

type PermissionDestination = 'personal' | 'official';

/**
 * Additive, idempotent runtime schema guard. The one-time marker preserves
 * existing official-publisher assignments without re-importing revoked grants.
 */
export async function ensureSocialPublishPermissions(db: any): Promise<void> {
  await db.prepare(`CREATE TABLE IF NOT EXISTS social_publish_permissions (
    user_id INTEGER NOT NULL,
    destination TEXT NOT NULL CHECK(destination IN ('personal', 'official')),
    designated_by INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, destination)
  )`).run();

  await db.prepare(`CREATE TABLE IF NOT EXISTS social_official_bot_credentials (
    platform TEXT PRIMARY KEY CHECK(platform IN ('telegram', 'bale')),
    chat_id TEXT NOT NULL,
    token_ciphertext TEXT NOT NULL,
    token_iv TEXT NOT NULL,
    token_auth_tag TEXT NOT NULL,
    token_fingerprint TEXT NOT NULL,
    updated_by INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`).run();

  // Preserve only explicitly designated legacy organisation bots. This is a
  // one-way compatibility migration: it never creates a new official channel.
  await db.prepare(`INSERT OR IGNORE INTO social_official_bot_credentials
    (platform, chat_id, token_ciphertext, token_iv, token_auth_tag, token_fingerprint, updated_by, updated_at)
    SELECT platform, chat_id, token_ciphertext, token_iv, token_auth_tag, token_fingerprint, user_id, updated_at
    FROM social_bot_credentials WHERE is_primary = 1`).run();

  const marker = await db.prepare(
    "SELECT setting_key FROM app_settings WHERE setting_key = 'social_publish_permissions_migrated_v1' LIMIT 1",
  ).first() as { setting_key: string } | null;
  if (marker) return;

  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO social_publish_permissions (user_id, destination, designated_by, created_at)
      SELECT user_id, 'official', designated_by, created_at FROM social_official_publishers`),
    db.prepare(`INSERT OR IGNORE INTO app_settings (setting_key, setting_json, updated_by, updated_at)
      VALUES ('social_publish_permissions_migrated_v1', '{"completed":true}', 0, ?)`).bind(now),
  ]);
}

export async function hasSocialPublishPermission(
  db: any,
  user: Pick<CentralUser, 'id' | 'isSuperAdmin'>,
  destination: PermissionDestination,
): Promise<boolean> {
  if (user.isSuperAdmin) return true;
  // A personal destination always resolves to this user's own credential in
  // the publishing route; no one can grant access to another person's channel.
  if (destination === 'personal') return true;
  const account = await db.prepare('SELECT role, is_active FROM users WHERE id = ? LIMIT 1').bind(user.id).first() as { role?: string; is_active?: number } | null;
  if (!account || Number(account.is_active) !== 1 || account.role !== 'admin') return false;
  await ensureSocialPublishPermissions(db);
  const grant = await db.prepare(
    'SELECT 1 AS allowed FROM social_publish_permissions WHERE user_id = ? AND destination = ? LIMIT 1',
  ).bind(user.id, destination).first() as { allowed: number } | null;
  return Boolean(grant);
}
