import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { ensureSocialPublishPermissions } from '@/lib/social-publish-permissions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Statement = { bind: (...values: unknown[]) => Statement };
type BatchDatabase = {
  prepare: (sql: string) => Statement;
  batch: (statements: Statement[]) => Promise<unknown>;
};

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

/** Backward-compatible owner-only endpoint. New UI uses /social-bot/permissions. */
export async function PUT(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const actor = await authenticateCentralRequest(request);
  if (!actor) return fail('Unauthorized', 401);
  if (!actor.isSuperAdmin) return fail('فقط مالک اصلی سامانه می‌تواند مجوز انتشار رسمی را تعیین یا لغو کند', 403);

  let body: unknown;
  try { body = await request.json(); } catch { return fail('درخواست نامعتبر است', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('درخواست نامعتبر است', 400);
  const rawIds = (body as Record<string, unknown>).userIds;
  if (!Array.isArray(rawIds)) return fail('فهرست کاربران مجاز معتبر نیست', 400);
  const ids = [...new Set(rawIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0 && id !== actor.id))];
  if (ids.length !== rawIds.length || ids.length > 100) return fail('فهرست کاربران مجاز معتبر نیست', 400);

  await ensureSocialPublishPermissions(db);
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    const users = await db.prepare(
      `SELECT id FROM users WHERE is_active = 1 AND is_super_admin = 0 AND id IN (${placeholders})`,
    ).bind(...ids).all<{ id: number }>();
    if ((users.results || []).length !== ids.length) return fail('فقط حساب‌های فعال غیرمالک قابل انتخاب هستند', 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const batchDb = db as unknown as BatchDatabase;
  const statements: Statement[] = [
    batchDb.prepare("DELETE FROM social_publish_permissions WHERE destination = 'official'"),
    batchDb.prepare('DELETE FROM social_official_publishers'),
  ];
  if (ids.length) {
    const values = ids.map(() => '(?, \'official\', ?, ?)').join(', ');
    statements.push(batchDb.prepare(
      'INSERT INTO social_publish_permissions (user_id, destination, designated_by, created_at) VALUES ' + values,
    ).bind(...ids.flatMap(id => [id, actor.id, now])));
    const legacyValues = ids.map(() => '(?, ?, ?)').join(', ');
    statements.push(batchDb.prepare(
      'INSERT INTO social_official_publishers (user_id, designated_by, created_at) VALUES ' + legacyValues,
    ).bind(...ids.flatMap(id => [id, actor.id, now])));
  }
  statements.push(batchDb.prepare(
    "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'designate_official_publishers', 'social_bot', 'official', ?, ?)",
  ).bind(actor.id, actor.username, 'userIds=' + ids.length, now));
  await batchDb.batch(statements);
  return NextResponse.json({ success: true, userIds: ids }, { headers: { 'Cache-Control': 'no-store, private' } });
}
