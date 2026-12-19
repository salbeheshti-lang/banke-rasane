import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULTS = { enabled: true, adminViewAllowed: true, updatedAt: null as string | null };

async function readSettings(db: { prepare: (sql: string) => { bind: (...values: unknown[]) => { first: <T>() => Promise<T | null> } } }) {
  const row = await db.prepare('SELECT setting_json FROM app_settings WHERE setting_key = ? LIMIT 1')
    .bind('suggestions').first<{ setting_json: string }>();
  try {
    const saved = row ? JSON.parse(row.setting_json) : {};
    return { ...DEFAULTS, ...(saved && typeof saved === 'object' ? saved : {}) };
  } catch { return DEFAULTS; }
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const settings = await readSettings(db);
  const canManage = user.isSuperAdmin || hasCentralPermission(user, 'manage_settings');
  return NextResponse.json(canManage ? settings : { enabled: settings.enabled }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ ok: false, error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  if (!user.isSuperAdmin && !hasCentralPermission(user, 'manage_settings')) {
    return NextResponse.json({ ok: false, error: 'فقط مدیر سیستم می‌تواند تنظیمات پیشنهادات را تغییر دهد' }, { status: 403 });
  }
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return NextResponse.json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, { status: 400 });
    body = parsed as Record<string, unknown>;
  } catch { return NextResponse.json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, { status: 400 }); }
  const current = await readSettings(db);
  const next = {
    enabled: typeof body.enabled === 'boolean' ? body.enabled : current.enabled,
    adminViewAllowed: typeof body.adminViewAllowed === 'boolean' ? body.adminViewAllowed : current.adminViewAllowed,
    updatedAt: new Date().toISOString(),
  };
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    'INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_json = excluded.setting_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
  ).bind('suggestions', JSON.stringify(next), user.id, now).run();
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(user.id, user.username, 'update_settings', 'settings', 'suggestions', 'enabled=' + next.enabled + ' adminView=' + next.adminViewAllowed, now).run();
  return NextResponse.json({ ok: true, settings: next }, { headers: { 'Cache-Control': 'no-store' } });
}
