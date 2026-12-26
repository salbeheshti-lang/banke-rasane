import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SETTING_KEY = 'media_optimization';
const DEFAULT_SETTINGS = {
  enabled: false,
  image: { format: 'png-lossless-deflate', preserveDimensions: true },
  video: { codec: 'h264', crf: 19, preserveDimensions: true, preserveFrameRate: true, preserveAudio: true },
  storagePolicy: 'lossless-with-original-fallback',
  updatedAt: null as string | null,
};

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

async function readSettings(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>) {
  const row = await db.prepare('SELECT setting_json FROM app_settings WHERE setting_key = ?')
    .bind(SETTING_KEY).first<{ setting_json: string }>();
  try {
    const saved = row?.setting_json ? JSON.parse(row.setting_json) : {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { ...DEFAULT_SETTINGS };
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      image: { ...DEFAULT_SETTINGS.image, ...(saved.image || {}) },
      video: { ...DEFAULT_SETTINGS.video, ...(saved.video || {}) },
      storagePolicy: 'lossless-with-original-fallback',
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  // Upload clients of every role need to read the non-sensitive processing flag.
  // Only managers / settings-authorized admins may change it (POST below).
  return NextResponse.json(await readSettings(db), { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  if (user.role !== 'manager' && !hasCentralPermission(user, 'manage_settings')) {
    return fail('فقط مدیر یا کاربر دارای مجوز مدیریت تنظیمات می‌تواند این گزینه را تغییر دهد', 403);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('بدنه درخواست معتبر نیست', 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return fail('بدنه درخواست معتبر نیست', 400);
  }
  if (Object.keys(body).some(key => key !== 'enabled')) return fail('فقط کلید روشن/خاموش بهینه‌سازی قابل تغییر است', 400);
  if (typeof body.enabled !== 'boolean') return fail('وضعیت بهینه‌سازی باید روشن یا خاموش باشد', 400);

  const current = await readSettings(db);
  const settings = { ...current, enabled: body.enabled, storagePolicy: 'lossless-with-original-fallback', updatedAt: new Date().toISOString() };
  const now = Math.floor(Date.now() / 1000);
  try {
    await db.prepare(`INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_json=excluded.setting_json,
      updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .bind(SETTING_KEY, JSON.stringify(settings), user.id, now).run();
    await db.prepare(
      "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'update_media_optimization', 'settings', ?, ?, ?)",
    ).bind(user.id, user.username, SETTING_KEY, 'enabled=' + String(settings.enabled) + '; storage=optimized-only', now).run();
    return NextResponse.json({ ok: true, settings }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return fail('ذخیره تنظیمات بهینه‌سازی رسانه ناموفق بود', 503);
  }
}
