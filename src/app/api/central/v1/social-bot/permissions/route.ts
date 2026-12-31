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

export async function PUT(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const actor = await authenticateCentralRequest(request);
  if (!actor) return fail('Unauthorized', 401);
  if (!actor.isSuperAdmin) return fail('فقط مالک اصلی سامانه می‌تواند مجوز انتشار کاربران را تعیین یا لغو کند', 403);

  let body: unknown;
  try { body = await request.json(); } catch { return fail('درخواست نامعتبر است', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('درخواست نامعتبر است', 400);
  const raw = (body as Record<string, unknown>).permissions;
  if (!Array.isArray(raw) || raw.length > 100) return fail('فهرست مجوزهای انتشار معتبر نیست', 400);

  const entries: Array<{ userId: number; destinations: Array<'personal' | 'official'> }> = [];
  const seen = new Set<number>();
  for (const value of raw) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('ساختار مجوز انتشار معتبر نیست', 400);
    const item = value as Record<string, unknown>;
    if (Object.keys(item).some(key => !['userId', 'destinations'].includes(key))) return fail('فیلد اضافی در مجوز انتشار پذیرفته نیست', 400);
    const userId = Number(item.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0 || userId === actor.id || seen.has(userId)) return fail('شناسهٔ کاربر در فهرست مجوزها معتبر نیست', 400);
    if (!Array.isArray(item.destinations) || item.destinations.length > 2) return fail('مقصدهای انتشار معتبر نیستند', 400);
    const destinations = [...new Set(item.destinations)];
    if (destinations.some(destination => destination !== 'personal' && destination !== 'official') || destinations.length !== item.destinations.length) {
      return fail('مقصد انتشار فقط می‌تواند شخصی یا رسمی باشد', 400);
    }
    seen.add(userId);
    entries.push({ userId, destinations: destinations as Array<'personal' | 'official'> });
  }

  await ensureSocialPublishPermissions(db);
  if (seen.size) {
    const placeholders = [...seen].map(() => '?').join(',');
    const active = await db.prepare(
      `SELECT id FROM users WHERE is_active = 1 AND is_super_admin = 0 AND role = 'admin' AND id IN (${placeholders})`,
    ).bind(...seen).all<{ id: number }>();
    if ((active.results || []).length !== seen.size) return fail('فقط حساب‌های فعال ادمین قابل دریافت مجوز انتشار کانال سازمانی هستند', 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const batchDb = db as unknown as BatchDatabase;
  const statements: Statement[] = [
    batchDb.prepare('DELETE FROM social_publish_permissions WHERE user_id != ?').bind(actor.id),
    batchDb.prepare('DELETE FROM social_official_publishers'),
  ];
  const grants = entries.flatMap(entry => entry.destinations.map(destination => ({
    userId: entry.userId, destination, designatedBy: actor.id, createdAt: now,
  })));
  if (grants.length) {
    const values = grants.map(() => '(?, ?, ?, ?)').join(', ');
    statements.push(batchDb.prepare(
      'INSERT INTO social_publish_permissions (user_id, destination, designated_by, created_at) VALUES ' + values,
    ).bind(...grants.flatMap(grant => [grant.userId, grant.destination, grant.designatedBy, grant.createdAt])));
  }
  const officialIds = entries.filter(entry => entry.destinations.includes('official')).map(entry => entry.userId);
  if (officialIds.length) {
    const values = officialIds.map(() => '(?, ?, ?)').join(', ');
    statements.push(batchDb.prepare(
      'INSERT INTO social_official_publishers (user_id, designated_by, created_at) VALUES ' + values,
    ).bind(...officialIds.flatMap(userId => [userId, actor.id, now])));
  }
  statements.push(batchDb.prepare(
    "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'update_social_publish_permissions', 'social_bot', 'all-users', ?, ?)",
  ).bind(actor.id, actor.username, 'users=' + entries.length + ';grants=' + grants.length, now));
  await batchDb.batch(statements);

  return NextResponse.json({
    success: true,
    permissions: entries,
  }, { headers: { 'Cache-Control': 'no-store, private' } });
}
