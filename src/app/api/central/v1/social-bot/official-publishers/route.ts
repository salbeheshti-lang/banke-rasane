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
  if (actor.role !== 'manager') return fail('فقط مدیر می‌تواند دسترسی کانال رسمی و ربات اصلی را مدیریت کند', 403);

  let body: unknown;
  try { body = await request.json(); } catch { return fail('درخواست نامعتبر است', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('درخواست نامعتبر است', 400);
  const input = body as Record<string, unknown>;
  const hasUserIds = Object.prototype.hasOwnProperty.call(input, 'userIds');
  const hasPrimaryBot = Object.prototype.hasOwnProperty.call(input, 'primaryBot');
  if (!hasUserIds && !hasPrimaryBot) return fail('عملیاتی برای ذخیره مشخص نشده است', 400);
  if (Object.keys(input).some(key => !['userIds', 'primaryBot'].includes(key))) return fail('فیلد اضافی در درخواست وجود دارد', 400);

  let ids: number[] | null = null;
  if (hasUserIds) {
    const rawIds = input.userIds;
    if (!Array.isArray(rawIds)) return fail('فهرست ادمین‌های مجاز معتبر نیست', 400);
    ids = [...new Set(rawIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (ids.length !== rawIds.length || ids.length > 100) return fail('فهرست ادمین‌های مجاز معتبر نیست', 400);
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      const admins = await db.prepare(
        `SELECT id FROM users WHERE role = 'admin' AND is_active = 1 AND id IN (${placeholders})`,
      ).bind(...ids).all<{ id: number }>();
      if ((admins.results || []).length !== ids.length) return fail('فقط حساب‌های ادمین فعال قابل انتخاب هستند', 400);
    }
  }

  let primaryBot: { userId: number; platform: 'telegram' | 'bale' } | null = null;
  if (hasPrimaryBot) {
    const raw = input.primaryBot;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('ربات اصلی انتخاب‌شده معتبر نیست', 400);
    const value = raw as Record<string, unknown>;
    const userId = Number(value.userId);
    const platform = String(value.platform || '');
    if (!Number.isSafeInteger(userId) || userId < 1 || !['telegram', 'bale'].includes(platform) ||
        Object.keys(value).some(key => !['userId', 'platform'].includes(key))) {
      return fail('حساب یا پلتفرم ربات اصلی معتبر نیست', 400);
    }
    const credential = await db.prepare(
      `SELECT c.user_id FROM social_bot_credentials c
       JOIN users u ON u.id = c.user_id
       WHERE c.user_id = ? AND c.platform = ? AND u.role IN ('manager','admin') AND u.is_active = 1
       LIMIT 1`,
    ).bind(userId, platform).first<{ user_id: number }>();
    if (!credential) return fail('برای این حساب در این پلتفرم ربات ذخیره‌شده و فعالی وجود ندارد', 404);
    primaryBot = { userId, platform: platform as 'telegram' | 'bale' };
  }

  const now = Math.floor(Date.now() / 1000);
  const batchDb = db as unknown as BatchDatabase;
  const statements: Statement[] = [];
  if (ids) {
    statements.push(batchDb.prepare('DELETE FROM social_official_publishers'));
    statements.push(...ids.map(id => batchDb.prepare(
      'INSERT INTO social_official_publishers (user_id, designated_by, created_at) VALUES (?, ?, ?)',
    ).bind(id, actor.id, now)));
    statements.push(batchDb.prepare(
      "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'designate_official_publishers', 'social_bot', 'official', ?, ?)",
    ).bind(actor.id, actor.username, `adminIds=${ids.join(',')}`, now));
  }
  if (primaryBot) {
    statements.push(batchDb.prepare(
      'UPDATE social_bot_credentials SET is_primary = 0 WHERE platform = ? AND is_primary = 1',
    ).bind(primaryBot.platform));
    statements.push(batchDb.prepare(
      'UPDATE social_bot_credentials SET is_primary = 1, updated_at = ? WHERE user_id = ? AND platform = ?',
    ).bind(now, primaryBot.userId, primaryBot.platform));
    statements.push(batchDb.prepare(
      "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'assign_official_social_bot', 'social_bot', ?, ?, ?)",
    ).bind(actor.id, actor.username, primaryBot.platform, 'credentialOwner=' + primaryBot.userId, now));
  }
  await batchDb.batch(statements);
  return NextResponse.json({
    success: true,
    ...(ids ? { userIds: ids } : {}),
    ...(primaryBot ? { primaryBot: { userId: primaryBot.userId, platform: primaryBot.platform } } : {}),
  }, { headers: { 'Cache-Control': 'no-store, private' } });
}
