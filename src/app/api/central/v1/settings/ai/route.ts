import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULT_MODEL = 'deepseek-v4-pro';
const ALLOWED_MODELS = new Set(['deepseek-v4-pro', 'deepseek-flash']);
const DEFAULT_FALLBACK_MODE = 'workers-ai';
const ALLOWED_FALLBACK_MODES = new Set(['manual', 'workers-ai']);
const WORKERS_AI_TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const DEFAULT_VISION_PROVIDER = 'deepseek';
const ALLOWED_VISION_PROVIDERS = new Set(['deepseek', 'workers-ai']);
const WORKERS_AI_VISION_MODEL = '@cf/mistralai/mistral-small-3.1-24b-instruct';
function canManageAI(user: Awaited<ReturnType<typeof authenticateCentralRequest>>): boolean {
  return !!user && (user.role === 'manager' || hasCentralPermission(user, 'manage_ai_models'));
}
function providerStatus() {
  let env: Record<string, any> = {};
  try { env = getCloudflareContext().env as Record<string, any>; } catch { /* Node test runtime */ }
  const has = (...keys: string[]) => keys.some(key => typeof env[key] === 'string' && String(env[key]).trim());
  const workersAI = !!env.AI && typeof env.AI.run === 'function';
  return {
    deepseek: has('DEEPSEEK_TEXT_API_KEY', 'DEEPSEEK_API_KEY', 'DEEPSEEK_KEY'),
    deepseekText: has('DEEPSEEK_TEXT_API_KEY', 'DEEPSEEK_API_KEY', 'DEEPSEEK_KEY'),
    deepseekVision: has('DEEPSEEK_VISION_API_KEY', 'DEEPSEEK_API_KEY', 'DEEPSEEK_KEY'),
    workersAi: workersAI,
    workersAiText: workersAI,
    workersAiVision: workersAI,
    gemini: has('GEMINI_API_KEY', 'GOOGLE_GEMINI_API_KEY'),
    openai: has('OPENAI_API_KEY'),
  };
}
async function readSettings(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>) {
  const row = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'ai_model_settings'").first<{ setting_json: string }>();
  try {
    const saved = row?.setting_json ? JSON.parse(row.setting_json) : {};
    return {
      deepSeekModel: ALLOWED_MODELS.has(saved?.deepSeekModel) ? saved.deepSeekModel : DEFAULT_MODEL,
      fallbackMode: ALLOWED_FALLBACK_MODES.has(saved?.fallbackMode) ? saved.fallbackMode : DEFAULT_FALLBACK_MODE,
      visionProvider: ALLOWED_VISION_PROVIDERS.has(saved?.visionProvider) ? saved.visionProvider : DEFAULT_VISION_PROVIDER,
    };
  } catch { return { deepSeekModel: DEFAULT_MODEL, fallbackMode: DEFAULT_FALLBACK_MODE, visionProvider: DEFAULT_VISION_PROVIDER }; }
}
export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  const settings = await readSettings(db);
  const response: Record<string, unknown> = { ...settings, primaryProvider: 'deepseek', fallbackProvider: 'workers-ai', workersAiTextModel: WORKERS_AI_TEXT_MODEL, workersAiVisionModel: WORKERS_AI_VISION_MODEL };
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
  if (Object.keys(body).some(key => !['deepSeekModel', 'fallbackMode', 'visionProvider'].includes(key)) ||
      typeof body.deepSeekModel !== 'string' || !ALLOWED_MODELS.has(body.deepSeekModel) ||
      (body.fallbackMode !== undefined && (typeof body.fallbackMode !== 'string' || !ALLOWED_FALLBACK_MODES.has(body.fallbackMode))) ||
      (body.visionProvider !== undefined && (typeof body.visionProvider !== 'string' || !ALLOWED_VISION_PROVIDERS.has(body.visionProvider)))) {
    return NextResponse.json({ error: 'مدل یا سیاست جایگزینی انتخاب‌شده معتبر نیست' }, { status: 400 });
  }
  const now = Math.floor(Date.now() / 1000);
  const fallbackMode = typeof body.fallbackMode === 'string' ? body.fallbackMode : DEFAULT_FALLBACK_MODE;
  const visionProvider = typeof body.visionProvider === 'string' ? body.visionProvider : DEFAULT_VISION_PROVIDER;
  const settings = { deepSeekModel: body.deepSeekModel, primaryProvider: 'deepseek', fallbackMode, fallbackProvider: 'workers-ai', visionProvider, updatedAt: new Date().toISOString() };
  try {
    await db.prepare(`INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at)
      VALUES ('ai_model_settings', ?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_json=excluded.setting_json, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .bind(JSON.stringify(settings), user!.id, now).run();
    await db.prepare("INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'update_ai_model_settings', 'settings', 'ai-model', ?, ?)")
      .bind(user!.id, user!.username, 'deepSeekModel=' + body.deepSeekModel + '; fallback=' + fallbackMode + '; vision=' + visionProvider, now).run();
    return NextResponse.json({ ok: true, deepSeekModel: body.deepSeekModel, primaryProvider: 'deepseek', fallbackMode, fallbackProvider: 'workers-ai', visionProvider }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch { return NextResponse.json({ error: 'ذخیره تنظیم مدل هوش مصنوعی ناموفق بود' }, { status: 503 }); }
}
