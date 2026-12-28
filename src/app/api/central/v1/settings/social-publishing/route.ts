import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULTS = {
  publicUrl: '',
  signatureText: 'بانک رسانه | آرشیو تخصصی برنامه‌های تلویزیونی',
  signatureLinkLabel: 'مشاهدهٔ بانک رسانه',
  updatedAt: null as string | null,
};

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

async function readSettings(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>, fallbackUrl: string) {
  const row = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'social_publishing' LIMIT 1")
    .first<{ setting_json: string }>();
  try {
    const saved = row?.setting_json ? JSON.parse(row.setting_json) : {};
    const values = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    const storedUrl = typeof values.publicUrl === 'string' ? normalizePublicUrl(values.publicUrl) : null;
    return {
      ...DEFAULTS,
      ...values,
      publicUrl: storedUrl || fallbackUrl,
    };
  } catch {
    return { ...DEFAULTS, publicUrl: fallbackUrl };
  }
}

function normalizePublicUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  const settings = await readSettings(db, new URL(request.url).origin);
  const canEdit = user.role === 'manager' || hasCentralPermission(user, 'manage_settings');
  return NextResponse.json({ ...settings, canEdit }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  if (user.role !== 'manager' && !hasCentralPermission(user, 'manage_settings')) {
    return fail('فقط مدیر یا کاربر دارای مجوز مدیریت تنظیمات می‌تواند امضای انتشار را تغییر دهد', 403);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('بدنه درخواست معتبر نیست', 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return fail('بدنه درخواست معتبر نیست', 400);
  }
  if (Object.keys(body).some(key => !['publicUrl', 'signatureText', 'signatureLinkLabel'].includes(key))) {
    return fail('فقط نشانی سایت و متن امضای انتشار پذیرفته می‌شود', 400);
  }

  const current = await readSettings(db, new URL(request.url).origin);
  const publicUrl = typeof body.publicUrl === 'string' ? normalizePublicUrl(body.publicUrl) : current.publicUrl;
  if (!publicUrl || publicUrl.length > 300) return fail('نشانی سایت باید یک لینک HTTPS معتبر و حداکثر ۳۰۰ نویسه باشد', 400);
  const signatureText = typeof body.signatureText === 'string' ? body.signatureText.trim() : current.signatureText;
  const signatureLinkLabel = typeof body.signatureLinkLabel === 'string' ? body.signatureLinkLabel.trim() : current.signatureLinkLabel;
  if (!signatureText || signatureText.length > 160 || !signatureLinkLabel || signatureLinkLabel.length > 80) {
    return fail('متن امضا باید حداکثر ۱۶۰ نویسه و عنوان لینک حداکثر ۸۰ نویسه باشد', 400);
  }

  const settings = { publicUrl, signatureText, signatureLinkLabel, updatedAt: new Date().toISOString() };
  const now = Math.floor(Date.now() / 1000);
  try {
    await db.prepare(`INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at)
      VALUES ('social_publishing', ?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_json=excluded.setting_json,
      updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .bind(JSON.stringify(settings), user.id, now).run();
    await db.prepare(
      "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'update_social_publishing_settings', 'settings', 'social_publishing', 'Updated public URL and publish signature', ?)",
    ).bind(user.id, user.username, now).run();
    return NextResponse.json({ ok: true, settings }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return fail('ذخیره تنظیمات امضای انتشار ناموفق بود', 503);
  }
}
