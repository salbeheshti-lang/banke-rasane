import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULT_REPORT_SETTINGS = {
  title: 'گزارش جامع آرشیو برنامه‌های تلویزیونی',
  subtitle: 'بانک رسانه — آرشیو تخصصی برنامه‌های تلویزیونی',
  organization: 'بانک رسانه',
  reportText: 'این گزارش به‌صورت خودکار از داده‌های انتخاب‌شده در آرشیو بانک رسانه تهیه شده است. اطلاعات و دسته‌بندی‌ها مطابق داده‌های ثبت‌شده در زمان تهیه گزارش هستند.',
  analyticsTitle: 'گزارش فعالیت و تحلیل',
  analyticsSubtitle: 'خلاصه مدیریتی فعالیت کاربران و وضعیت آرشیو',
  activityTitle: 'گزارش سوابق فعالیت کاربران',
  activitySubtitle: 'ثبت عملیات کاربران سامانه بانک رسانه',
  updatedAt: null as string | null,
};
function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}
async function readSettings(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>) {
  const row = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'report_settings'").first<{ setting_json: string }>();
  try {
    const saved = row?.setting_json ? JSON.parse(row.setting_json) : {};
    return { ...DEFAULT_REPORT_SETTINGS, ...(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}) };
  } catch { return { ...DEFAULT_REPORT_SETTINGS }; }
}
export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  return NextResponse.json(await readSettings(db), { headers: { 'Cache-Control': 'private, no-store' } });
}
export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  if (user.role !== 'manager' && !hasCentralPermission(user, 'manage_settings')) {
    return fail('فقط مدیر یا کاربر دارای مجوز مدیریت تنظیمات می‌تواند تنظیمات گزارش را تغییر دهد', 403);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('بدنه درخواست معتبر نیست', 400);
    body = parsed as Record<string, unknown>;
  } catch { return fail('بدنه درخواست معتبر نیست', 400); }
  if (Object.keys(body).some(key => !['title', 'subtitle', 'organization', 'reportText', 'analyticsTitle', 'analyticsSubtitle', 'activityTitle', 'activitySubtitle'].includes(key))) {
    return fail('فقط فیلدهای تنظیمات گزارش پذیرفته می‌شوند', 400);
  }
  const current = await readSettings(db);
  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 180) : current.title;
  const subtitle = typeof body.subtitle === 'string' && body.subtitle.trim() ? body.subtitle.trim().slice(0, 240) : current.subtitle;
  const organization = typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim().slice(0, 160) : current.organization;
  const reportText = typeof body.reportText === 'string' ? body.reportText.trim().slice(0, 4000) : current.reportText;
  const analyticsTitle = typeof body.analyticsTitle === 'string' && body.analyticsTitle.trim() ? body.analyticsTitle.trim().slice(0, 180) : current.analyticsTitle;
  const analyticsSubtitle = typeof body.analyticsSubtitle === 'string' && body.analyticsSubtitle.trim() ? body.analyticsSubtitle.trim().slice(0, 240) : current.analyticsSubtitle;
  const activityTitle = typeof body.activityTitle === 'string' && body.activityTitle.trim() ? body.activityTitle.trim().slice(0, 180) : current.activityTitle;
  const activitySubtitle = typeof body.activitySubtitle === 'string' && body.activitySubtitle.trim() ? body.activitySubtitle.trim().slice(0, 240) : current.activitySubtitle;
  const settings = { title, subtitle, organization, reportText, analyticsTitle, analyticsSubtitle, activityTitle, activitySubtitle, updatedAt: new Date().toISOString() };
  const now = Math.floor(Date.now() / 1000);
  try {
    await db.prepare(`INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at)
      VALUES ('report_settings', ?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_json=excluded.setting_json,
      updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .bind(JSON.stringify(settings), user.id, now).run();
    await db.prepare(
      "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'update_report_settings', 'settings', 'report', 'Updated shared report defaults', ?)",
    ).bind(user.id, user.username, now).run();
    return NextResponse.json({ ok: true, settings }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return fail('ذخیره تنظیمات گزارش ناموفق بود', 503);
  }
}
