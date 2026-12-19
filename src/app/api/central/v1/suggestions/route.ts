import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const jsonError = (error: string, status: number) => NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

async function readSettings(db: { prepare: (sql: string) => { bind: (...values: unknown[]) => { first: <T>() => Promise<T | null> } } }) {
  const row = await db.prepare('SELECT setting_json FROM app_settings WHERE setting_key = ? LIMIT 1')
    .bind('suggestions').first<{ setting_json: string }>();
  try {
    const saved = row ? JSON.parse(row.setting_json) : {};
    return { enabled: true, adminViewAllowed: true, ...(saved && typeof saved === 'object' ? saved : {}) };
  } catch { return { enabled: true, adminViewAllowed: true }; }
}

function canViewInbox(user: { isSuperAdmin: boolean; role: string; permissions: string[] }, settings: { adminViewAllowed: boolean }) {
  // Manager is above admin and must retain inbox access when delegated admin access is disabled.
  if (user.isSuperAdmin || user.role === 'manager') return true;
  return user.role === 'admin' && settings.adminViewAllowed && user.permissions.includes('manage_users');
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('برای ثبت پیشنهاد ابتدا وارد حساب شوید', 401);
  const settings = await readSettings(db);
  if (!settings.enabled) return jsonError('ثبت پیشنهاد فعلاً توسط مدیر غیرفعال شده است', 403);

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return jsonError('متن پیام معتبر نیست', 400);
    body = parsed as Record<string, unknown>;
  } catch { return jsonError('متن پیام معتبر نیست', 400); }
  const message = String(body.message || '').trim();
  const category = String(body.category || 'پیشنهاد').trim().slice(0, 40) || 'پیشنهاد';
  if (message.length < 8) return jsonError('متن پیام باید حداقل ۸ نویسه باشد', 400);
  if (message.length > 5000) return jsonError('متن پیام نباید بیشتر از ۵۰۰۰ نویسه باشد', 400);
  const now = Math.floor(Date.now() / 1000);
  const result = await db.prepare(
    "INSERT INTO user_suggestions (user_id, username, message, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?)",
  ).bind(user.id, user.username, message, category, now, now).run();
  const id = Number((result as { meta?: { last_row_id?: number } }).meta?.last_row_id || 0);
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(user.id, user.username, 'submit_suggestion', 'suggestion', String(id), category, now).run();
  return NextResponse.json({ success: true, id, message: 'پیام شما برای مدیر ثبت شد' }, { status: 201 });
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('احراز هویت لازم است', 401);
  const settings = await readSettings(db);
  if (!canViewInbox(user, settings)) return jsonError('مشاهده پیام‌های کاربران در حال حاضر فقط برای مدیر سیستم مجاز است', 403);
  const requested = Number.parseInt(new URL(request.url).searchParams.get('limit') || '100', 10);
  const limit = Number.isFinite(requested) ? Math.max(1, Math.min(requested, 200)) : 100;
  const result = await db.prepare(
    'SELECT id, user_id AS userId, username, message, category, status, admin_note AS adminNote, created_at AS createdAt, updated_at AS updatedAt FROM user_suggestions ORDER BY created_at DESC LIMIT ?',
  ).bind(limit).all<Record<string, unknown>>();
  return NextResponse.json({ suggestions: result.results || [] }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function PUT(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('احراز هویت لازم است', 401);
  const settings = await readSettings(db);
  if (!canViewInbox(user, settings)) return jsonError('مدیریت پیام‌های کاربران در حال حاضر فقط برای مدیر سیستم مجاز است', 403);
  const id = Number(new URL(request.url).searchParams.get('id'));
  if (!Number.isSafeInteger(id) || id < 1) return jsonError('شناسه پیام معتبر نیست', 400);
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return jsonError('اطلاعات نامعتبر است', 400);
    body = parsed as Record<string, unknown>;
  } catch { return jsonError('اطلاعات نامعتبر است', 400); }
  const status = String(body.status || 'new');
  if (!['new', 'reviewing', 'resolved', 'rejected'].includes(status)) return jsonError('وضعیت انتخاب‌شده معتبر نیست', 400);
  const adminNote = String(body.adminNote || '').trim().slice(0, 2000);
  const now = Math.floor(Date.now() / 1000);
  const result = await db.prepare('UPDATE user_suggestions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?')
    .bind(status, adminNote, now, id).run();
  const changes = Number((result as { meta?: { changes?: number } }).meta?.changes || 0);
  if (!changes) return jsonError('پیام پیدا نشد', 404);
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(user.id, user.username, 'review_suggestion', 'suggestion', String(id), status, now).run();
  return NextResponse.json({ success: true });
}
