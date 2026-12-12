import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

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
  if (actor.role !== 'manager') return fail('فقط مدیر می‌تواند ادمین‌های مجاز انتشار در کانال اصلی را تعیین کند', 403);

  let body: unknown;
  try { body = await request.json(); } catch { return fail('درخواست نامعتبر است', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('درخواست نامعتبر است', 400);
  const rawIds = (body as Record<string, unknown>).userIds;
  if (!Array.isArray(rawIds)) return fail('فهرست ادمین‌های مجاز معتبر نیست', 400);
  const ids = [...new Set(rawIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (ids.length !== rawIds.length || ids.length > 100) return fail('فهرست ادمین‌های مجاز معتبر نیست', 400);

  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    const admins = await db.prepare(
      `SELECT id FROM users WHERE role = 'admin' AND is_active = 1 AND id IN (${placeholders})`,
    ).bind(...ids).all<{ id: number }>();
    if ((admins.results || []).length !== ids.length) return fail('فقط حساب‌های ادمین فعال قابل انتخاب هستند', 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const batchDb = db as unknown as BatchDatabase;
  const statements: Statement[] = [
    batchDb.prepare('DELETE FROM social_official_publishers'),
    ...ids.map(id => batchDb.prepare(
      'INSERT INTO social_official_publishers (user_id, designated_by, created_at) VALUES (?, ?, ?)',
    ).bind(id, actor.id, now)),
    batchDb.prepare(
      "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'designate_official_publishers', 'social_bot', 'official', ?, ?)",
    ).bind(actor.id, actor.username, `adminIds=${ids.join(',')}`, now),
  ];
  await batchDb.batch(statements);
  return NextResponse.json({ success: true, userIds: ids }, { headers: { 'Cache-Control': 'no-store, private' } });
}
