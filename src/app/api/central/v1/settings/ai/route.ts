import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { getAiProviderStatus, saveAiProviderKeys } from '@/lib/ai-provider-secrets';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULT_MODEL = 'deepseek-v4-pro';
const DEFAULT_OPTIMIZATION_PROVIDER = 'auto';
const ALLOWED_OPTIMIZATION_PROVIDERS = new Set(['auto', 'gemini', 'openai', 'workers-ai']);
const ALLOWED_MODELS = new Set(['deepseek-v4-pro', 'deepseek-flash']);
const DEFAULT_FALLBACK_MODE = 'workers-ai';
const ALLOWED_FALLBACK_MODES = new Set(['manual', 'workers-ai']);
const WORKERS_AI_TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const WORKERS_AI_QWEN_MODEL = '@cf/qwen/qwen3.8-27b';
const DEFAULT_DECOR_PROVIDER = 'qwen-workers-ai';
const ALLOWED_DECOR_PROVIDERS = new Set(['qwen-workers-ai', 'gemini', 'openai']);
const ALLOWED_VISION_PROVIDERS = new Set(['deepseek', 'workers-ai', 'gemini', 'openai', 'qwen', 'qwen-workers-ai']);
const ALLOWED_TEXT_PROVIDERS = new Set(['deepseek', 'gemini', 'openai', 'qwen-workers-ai']);
const ALLOWED_GEMINI_MODELS = new Set(['gemini-2.5-flash', 'gemini-2.5-pro']);
const ALLOWED_OPENAI_MODELS = new Set(['gpt-4.1-mini', 'gpt-4.1']);
const WORKERS_AI_VISION_MODEL = '@cf/mistralai/mistral-small-3.1-24b-instruct';
const ALLOWED_QWEN_VISION_MODELS = new Set(['qwen3-vl-plus']);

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
    qwenWorkersAi: workersAI,
  };
}

async function readSettings(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>) {
  const row = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'ai_model_settings'").first<{ setting_json: string }>();
  try {
    const saved = row?.setting_json ? JSON.parse(row.setting_json) : {};
    return {
      deepSeekModel: ALLOWED_MODELS.has(saved?.deepSeekModel) ? saved.deepSeekModel : DEFAULT_MODEL,
      optimizationProvider: ALLOWED_OPTIMIZATION_PROVIDERS.has(saved?.optimizationProvider) ? saved.optimizationProvider : DEFAULT_OPTIMIZATION_PROVIDER,
      textProvider: ALLOWED_TEXT_PROVIDERS.has(saved?.textProvider) ? saved.textProvider : 'qwen-workers-ai',
      decorProvider: ALLOWED_DECOR_PROVIDERS.has(saved?.decorProvider) ? saved.decorProvider :
        (ALLOWED_DECOR_PROVIDERS.has(saved?.visionProvider) ? saved.visionProvider : DEFAULT_DECOR_PROVIDER),
      geminiModel: ALLOWED_GEMINI_MODELS.has(saved?.geminiModel) ? saved.geminiModel : 'gemini-2.5-flash',
      openaiModel: ALLOWED_OPENAI_MODELS.has(saved?.openaiModel) ? saved.openaiModel : 'gpt-4.1-mini',
      fallbackMode: ALLOWED_FALLBACK_MODES.has(saved?.fallbackMode) ? saved.fallbackMode : DEFAULT_FALLBACK_MODE,
      visionProvider: ALLOWED_VISION_PROVIDERS.has(saved?.visionProvider) ? saved.visionProvider : DEFAULT_DECOR_PROVIDER,
      qwenVisionModel: ALLOWED_QWEN_VISION_MODELS.has(saved?.qwenVisionModel) ? saved.qwenVisionModel : 'qwen3-vl-plus',
      qwenEndpoint: typeof saved?.qwenEndpoint === 'string' && /^https:\/\/[a-z0-9.-]+\.maas\.aliyuncs\.com\/compatible-mode\/v1$/i.test(saved.qwenEndpoint.replace(/\/+$/, '')) ? saved.qwenEndpoint.replace(/\/+$/, '') : '',
    };
  } catch {
    return { deepSeekModel: DEFAULT_MODEL, optimizationProvider: DEFAULT_OPTIMIZATION_PROVIDER, textProvider: 'qwen-workers-ai', decorProvider: DEFAULT_DECOR_PROVIDER, geminiModel: 'gemini-2.5-flash', openaiModel: 'gpt-4.1-mini', fallbackMode: DEFAULT_FALLBACK_MODE, visionProvider: DEFAULT_DECOR_PROVIDER, qwenVisionModel: 'qwen3-vl-plus', qwenEndpoint: '' };
  }
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  const settings = await readSettings(db);
  const response: Record<string, unknown> = {
    ...settings,
    primaryProvider: settings.decorProvider,
    decorProvider: settings.decorProvider,
    fallbackProvider: 'workers-ai',
    workersAiTextModel: WORKERS_AI_TEXT_MODEL,
    workersAiVisionModel: WORKERS_AI_VISION_MODEL,
    qwenWorkersAiModel: WORKERS_AI_QWEN_MODEL,
  };
  if (canManageAI(user)) {
    const stored = await getAiProviderStatus(db);
    response.providers = { ...providerStatus(), ...stored };
  }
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

  const allowedKeys = ['deepSeekModel', 'optimizationProvider', 'textProvider', 'decorProvider', 'geminiModel', 'openaiModel', 'fallbackMode', 'visionProvider', 'geminiApiKey', 'openaiApiKey', 'qwenApiKey', 'qwenVisionModel', 'qwenEndpoint', 'removeGeminiKey', 'removeOpenaiKey', 'removeQwenKey'];
  if (Object.keys(body).some(key => !allowedKeys.includes(key)) ||
      (body.deepSeekModel !== undefined && (typeof body.deepSeekModel !== 'string' || !ALLOWED_MODELS.has(body.deepSeekModel))) ||
      (body.optimizationProvider !== undefined && (typeof body.optimizationProvider !== 'string' || !ALLOWED_OPTIMIZATION_PROVIDERS.has(body.optimizationProvider))) ||
      (body.textProvider !== undefined && (typeof body.textProvider !== 'string' || !ALLOWED_TEXT_PROVIDERS.has(body.textProvider))) ||
      (body.decorProvider !== undefined && (typeof body.decorProvider !== 'string' || !ALLOWED_DECOR_PROVIDERS.has(body.decorProvider))) ||
      (body.geminiModel !== undefined && (typeof body.geminiModel !== 'string' || !ALLOWED_GEMINI_MODELS.has(body.geminiModel))) ||
      (body.openaiModel !== undefined && (typeof body.openaiModel !== 'string' || !ALLOWED_OPENAI_MODELS.has(body.openaiModel))) ||
      (body.fallbackMode !== undefined && (typeof body.fallbackMode !== 'string' || !ALLOWED_FALLBACK_MODES.has(body.fallbackMode))) ||
      (body.visionProvider !== undefined && (typeof body.visionProvider !== 'string' || !ALLOWED_VISION_PROVIDERS.has(body.visionProvider))) ||
      (body.qwenVisionModel !== undefined && (typeof body.qwenVisionModel !== 'string' || !ALLOWED_QWEN_VISION_MODELS.has(body.qwenVisionModel))) ||
      (body.qwenEndpoint !== undefined && (typeof body.qwenEndpoint !== 'string' || body.qwenEndpoint.length > 300 || (body.qwenEndpoint.trim() !== '' && !/^https:\/\/[a-z0-9.-]+\.maas\.aliyuncs\.com\/compatible-mode\/v1\/?$/i.test(body.qwenEndpoint.trim())))) ||
      (body.qwenApiKey !== undefined && (typeof body.qwenApiKey !== 'string' || body.qwenApiKey.length > 500)) ||
      (body.removeQwenKey !== undefined && typeof body.removeQwenKey !== 'boolean') ||
      (body.geminiApiKey !== undefined && (typeof body.geminiApiKey !== 'string' || body.geminiApiKey.length > 500)) ||
      (body.openaiApiKey !== undefined && (typeof body.openaiApiKey !== 'string' || body.openaiApiKey.length > 500)) ||
      (body.removeGeminiKey !== undefined && typeof body.removeGeminiKey !== 'boolean') ||
      (body.removeOpenaiKey !== undefined && typeof body.removeOpenaiKey !== 'boolean')) {
    return NextResponse.json({ error: 'مدل، ارائه‌دهنده یا کلید واردشده معتبر نیست' }, { status: 400 });
  }

  const previous = await readSettings(db);
  const deepSeekModel = typeof body.deepSeekModel === 'string' ? body.deepSeekModel : previous.deepSeekModel;
  const optimizationProvider = typeof body.optimizationProvider === 'string' ? body.optimizationProvider : previous.optimizationProvider;
  const decorProvider = typeof body.decorProvider === 'string' ? body.decorProvider
    : typeof body.visionProvider === 'string' && ALLOWED_DECOR_PROVIDERS.has(body.visionProvider) ? body.visionProvider
      : previous.decorProvider;
  // Keep legacy settings in sync so every active stage uses the same provider.
  const textProvider = decorProvider;
  const geminiModel = typeof body.geminiModel === 'string' ? body.geminiModel : previous.geminiModel;
  const openaiModel = typeof body.openaiModel === 'string' ? body.openaiModel : previous.openaiModel;
  const fallbackMode = typeof body.fallbackMode === 'string' ? body.fallbackMode : previous.fallbackMode;
  const visionProvider = decorProvider;
  const qwenVisionModel = typeof body.qwenVisionModel === 'string' ? body.qwenVisionModel : previous.qwenVisionModel;
  const qwenEndpoint = typeof body.qwenEndpoint === 'string' ? body.qwenEndpoint.trim().replace(/\/+$/, '') : previous.qwenEndpoint;

  try {
    const keyStatus = await saveAiProviderKeys(db, String(user!.id), {
      geminiApiKey: body.geminiApiKey as string | undefined,
      openaiApiKey: body.openaiApiKey as string | undefined,
      qwenApiKey: body.qwenApiKey as string | undefined,
      removeGeminiKey: body.removeGeminiKey === true,
      removeOpenaiKey: body.removeOpenaiKey === true,
      removeQwenKey: body.removeQwenKey === true,
    });
    const now = Math.floor(Date.now() / 1000);
    const settings = { deepSeekModel, optimizationProvider, textProvider, decorProvider, geminiModel, openaiModel, primaryProvider: decorProvider, fallbackMode, fallbackProvider: 'workers-ai', visionProvider: decorProvider, qwenVisionModel, qwenEndpoint, updatedAt: new Date().toISOString() };
    await db.prepare(`INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at)
      VALUES ('ai_model_settings', ?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_json=excluded.setting_json, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .bind(JSON.stringify(settings), user!.id, now).run();
    const selectedTextModel = textProvider === 'gemini' ? geminiModel
      : textProvider === 'openai' ? openaiModel
        : textProvider === 'qwen-workers-ai' ? WORKERS_AI_QWEN_MODEL : deepSeekModel;
    await db.prepare("INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'update_ai_model_settings', 'settings', 'ai-model', ?, ?)")
      .bind(user!.id, user!.username, 'provider=' + decorProvider + '; model=' + selectedTextModel + '; optimization=' + optimizationProvider + '; fallback=' + fallbackMode + '; vision=' + visionProvider + '; geminiKey=' + (keyStatus.gemini ? 'configured' : 'missing') + '; openaiKey=' + (keyStatus.openai ? 'configured' : 'missing') + '; qwenKey=' + (keyStatus.qwen ? 'configured' : 'missing'), now).run();
    return NextResponse.json({ ok: true, ...settings, providers: { ...providerStatus(), ...keyStatus } }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    console.error('[ai-settings] save failed', message);
    return NextResponse.json({ error: message === 'AI_SECRET_ENCRYPTION_NOT_CONFIGURED' ? 'رمزنگاری کلیدهای API در سرور آماده نیست؛ تنظیم امنیتی Worker QA را بررسی کنید.' : 'ذخیره تنظیم مدل هوش مصنوعی ناموفق بود' }, { status: 503 });
  }
}
