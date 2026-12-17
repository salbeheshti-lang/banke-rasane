import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULT_MODEL = 'deepseek-v4-pro';
const ALLOWED_MODELS = new Set(['deepseek-v4-pro', 'deepseek-flash']);
function canManageAI(user: Awaited<ReturnType<typeof authenticateCentralRequest>>): boolean {
  return !!user && (user.role === 'manager' || hasCentralPermission(user, 'manage_ai_models'));
}
function providerStatus() {
  let env: Record<string, unknown> = {};
  try { env = getCloudflareContext().env as Record<string, unknown>; } catch { /* Node test runtime */ }
  const has = (...keys: string[]) => keys.some(key => typeof env[key] === 'string' && String(env[key]).trim());
  return {
    deepseek: has('DEEPSEEK_API_KEY', 'DEEPSEEK_KEY'),
    gemini: has('GEMINI_API_KEY', 'GOOGLE_GEMINI_API_KEY'),
    openai: has('OPENAI_API_KEY'),
  };
}
async function readModel(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>) {
  const row = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'ai_model_settings'").first<{ setting_json: string }>();
  try {
    const saved = row?.setting_json ? JSON.parse(row.setting_json) : {};
    return ALLOWED_MODELS.has(saved?.deepSeekModel) ? saved.deepSeekModel : DEFAULT_MODEL;
  } catch { return DEFAULT_MODEL; }
}
export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  const response: Record<string, unknown> = { deepSeekModel: await readModel(db), primaryProvider: 'deepseek', fallbackMode: 'manual' };
  if (canManageAI(user)) response.providers = providerStatus();
  return NextResponse.json(response, { headers: { 'Cache-Control': 'private, no-store' } });
}
export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!canManageAI(user)) return NextResponse.json({ error: 'فقط مدیر یا ادمین دارای مجوز مدیریت مدل‌های هوش مصنوعی اجازه تغییر دارد' }, { status: user ? 403 : 401 });
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return NextResponse.json({ error: 'درخواست نامعتبر است' }, { status: 400 });
    body = parsed as Record<string, unknown>;
  } catch { return NextResponse.json({ error: 'درخواست نامعتبر است' }, { status: 400 }); }
  if (Object.keys(body).some(key => key !== 'deepSeekModel') || typeof body.deepSeekModel !== 'string' || !ALLOWED_MODELS.has(body.deepSeekModel)) {
    return NextResponse.json({ error: 'مدل انتخاب‌شده در فهرست مدل‌های مجاز DeepSeek نیست' }, { status: 400 });
  }
  const now = Math.floor(Date.now() / 1000);
  const settings = { deepSeekModel: body.deepSeekModel, primaryProvider: 'deepseek', fallbackMode: 'manual', updatedAt: new Date().toISOString() };
  try {
    await db.prepare(`INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at)
      VALUES ('ai_model_settings', ?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_json=excluded.setting_json, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .bind(JSON.stringify(settings), user!.id, now).run();
    await db.prepare("INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'update_ai_model_settings', 'settings', 'ai-model', ?, ?)")
      .bind(user!.id, user!.username, 'deepSeekModel=' + body.deepSeekModel + '; fallback=manual', now).run();
    return NextResponse.json({ ok: true, deepSeekModel: body.deepSeekModel, primaryProvider: 'deepseek', fallbackMode: 'manual' }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch { return NextResponse.json({ error: 'ذخیره تنظیم مدل هوش مصنوعی ناموفق بود' }, { status: 503 }); }
}
