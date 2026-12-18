import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { getAiProviderKey, requestExternalAiVisionJson } from '@/lib/ai-provider-secrets';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  if (user.role !== 'manager' && !hasCentralPermission(user, 'manage_ai_models')) {
    return NextResponse.json({ error: 'مجوز مدیریت مدل‌های هوش مصنوعی لازم است' }, { status: 403 });
  }
  let body: any;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'درخواست نامعتبر است' }, { status: 400 }); }
  const provider = body?.provider;
  if (provider !== 'gemini' && provider !== 'openai' && provider !== 'qwen') return NextResponse.json({ error: 'ارائه‌دهنده معتبر نیست' }, { status: 400 });
  try {
    const key = await getAiProviderKey(db, provider);
    if (!key) return NextResponse.json({ ok: false, error: 'ابتدا کلید API این سرویس را ذخیره کنید.' }, { status: 400 });
    const row = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'ai_model_settings'").first<{ setting_json: string }>();
    let settings: any = {};
    try { settings = row?.setting_json ? JSON.parse(row.setting_json) : {}; } catch {}
    const model = provider === 'gemini'
      ? (settings.geminiModel === 'gemini-2.5-pro' ? 'gemini-2.5-pro' : 'gemini-2.5-flash')
      : provider === 'openai'
        ? (settings.openaiModel === 'gpt-4.1' ? 'gpt-4.1' : 'gpt-4.1-mini')
        : (settings.qwenVisionModel === 'qwen3-vl-plus' ? 'qwen3-vl-plus' : 'qwen3-vl-plus');
    const endpoint = provider === 'qwen' ? String(settings.qwenEndpoint || '') : '';
    if (provider === 'qwen' && !endpoint) return NextResponse.json({ ok: false, error: 'ابتدا نشانی Workspace در Qwen Model Studio را ذخیره کنید.' }, { status: 400 });
    const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=';
    const result = await requestExternalAiVisionJson(provider, key, model,
      'این یک آزمون اتصال بینایی است. تصویر آزمایشی را دریافت کن و فقط یک شیء JSON معتبر با کلید ok و مقدار true برگردان.',
      [testImage], 128, endpoint);
    const parsed = JSON.parse(result.content.replace(/^`{3}(?:json)?\s*/i, '').replace(/\s*`{3}$/, ''));
    if (parsed?.ok !== true) throw new Error('AI_PROVIDER_TEST_INVALID_RESPONSE');
    return NextResponse.json({ ok: true, provider, model: result.model, vision: true }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    const messages: Record<string, string> = {
      AI_SECRET_ENCRYPTION_NOT_CONFIGURED: 'رمزنگاری کلیدها در سرور آماده نیست.',
      AI_GEMINI_AUTH_FAILED: 'کلید Gemini معتبر نیست یا مجوز دسترسی ندارد.',
      AI_OPENAI_AUTH_FAILED: 'کلید OpenAI معتبر نیست یا مجوز دسترسی ندارد.',
      AI_QWEN_AUTH_FAILED: 'کلید Qwen معتبر نیست یا مجوز دسترسی ندارد.',
      AI_GEMINI_QUOTA_EXCEEDED: 'سهمیه یا اعتبار Gemini کافی نیست.',
      AI_OPENAI_QUOTA_EXCEEDED: 'سهمیه یا اعتبار OpenAI کافی نیست.',
      AI_QWEN_QUOTA_EXCEEDED: 'سهمیه یا اعتبار Qwen کافی نیست.',
      AI_GEMINI_UNAVAILABLE: 'سرویس Gemini پاسخ معتبر نداد.',
      AI_OPENAI_UNAVAILABLE: 'سرویس OpenAI پاسخ معتبر نداد.',
      AI_QWEN_UNAVAILABLE: 'سرویس Qwen پاسخ معتبر نداد.',
      AI_QWEN_ENDPOINT_MISSING: 'نشانی Workspace در Qwen Model Studio معتبر نیست.',
      AI_PROVIDER_TEST_INVALID_RESPONSE: 'کلید پذیرفته شد، اما آزمون تصویری پاسخ معتبر دریافت نکرد.',
    };
    console.error('[ai-settings] vision provider connection test failed', provider, code);
    return NextResponse.json({ ok: false, error: messages[code] || 'آزمون تصویری برقرار نشد؛ وضعیت کلید، مدل و دسترسی حساب را بررسی کنید.' }, { status: 502, headers: { 'Cache-Control': 'no-store, private' } });
  }
}
