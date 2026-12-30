import type { CentralUser } from '@/lib/central-d1';

type PermissionDestination = 'personal' | 'official';

type SocialPermissionDb = {
  prepare: (sql: string) => {
    bind: (...values: unknown[]) => any;
    first: <T = unknown>() => Promise<T | null>;
    run: () => Promise<unknown>;
  };
  batch: (statements: any[]) => Promise<unknown>;
};

/**
 * Additive, idempotent runtime schema guard. The one-time marker preserves
 * existing official-publisher assignments without re-importing revoked grants.
 */
export async function ensureSocialPublishPermissions(db: SocialPermissionDb): Promise<void> {
  await db.prepare(`CREATE TABLE IF NOT EXISTS social_publish_permissions (
    user_id INTEGER NOT NULL,
    destination TEXT NOT NULL CHECK(destination IN ('personal', 'official')),
    designated_by INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, destination)
  )`).run();

  const marker = await db.prepare(
    "SELECT setting_key FROM app_settings WHERE setting_key = 'social_publish_permissions_migrated_v1' LIMIT 1",
  ).first<{ setting_key: string }>();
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
  db: SocialPermissionDb,
  user: Pick<CentralUser, 'id' | 'isSuperAdmin'>,
  destination: PermissionDestination,
): Promise<boolean> {
  if (user.isSuperAdmin) return true;
  await ensureSocialPublishPermissions(db);
  const grant = await db.prepare(
    'SELECT 1 AS allowed FROM social_publish_permissions WHERE user_id = ? AND destination = ? LIMIT 1',
  ).bind(user.id, destination).first<{ allowed: number }>();
  return Boolean(grant);
}
