import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { getAiProviderKey, requestExternalAiJson } from '@/lib/ai-provider-secrets';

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
  if (provider !== 'gemini' && provider !== 'openai') return NextResponse.json({ error: 'ارائه‌دهنده معتبر نیست' }, { status: 400 });
  try {
    const key = await getAiProviderKey(db, provider);
    if (!key) return NextResponse.json({ ok: false, error: 'ابتدا کلید API این سرویس را ذخیره کنید.' }, { status: 400 });
    const row = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'ai_model_settings'").first<{ setting_json: string }>();
    let settings: any = {};
    try { settings = row?.setting_json ? JSON.parse(row.setting_json) : {}; } catch {}
    const model = provider === 'gemini'
      ? (settings.geminiModel === 'gemini-2.5-pro' ? 'gemini-2.5-pro' : 'gemini-2.5-flash')
      : (settings.openaiModel === 'gpt-4.1' ? 'gpt-4.1' : 'gpt-4.1-mini');
    const result = await requestExternalAiJson(provider, key, model, [
      { role: 'system', content: 'Return only a valid JSON object with one property: ok, set to true.' },
      { role: 'user', content: 'Test the API connection. Return {"ok":true}.' },
    ], 128);
    const parsed = JSON.parse(result.content.replace(/^`{3}(?:json)?\s*/i, '').replace(/\s*`{3}$/, ''));
    if (parsed?.ok !== true) throw new Error('AI_PROVIDER_TEST_INVALID_RESPONSE');
    return NextResponse.json({ ok: true, provider, model: result.model }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    const messages: Record<string, string> = {
      AI_SECRET_ENCRYPTION_NOT_CONFIGURED: 'رمزنگاری کلیدها در سرور آماده نیست.',
      AI_GEMINI_AUTH_FAILED: 'کلید Gemini معتبر نیست یا مجوز دسترسی ندارد.',
      AI_OPENAI_AUTH_FAILED: 'کلید OpenAI معتبر نیست یا مجوز دسترسی ندارد.',
      AI_GEMINI_QUOTA_EXCEEDED: 'سهمیه یا اعتبار Gemini کافی نیست.',
      AI_OPENAI_QUOTA_EXCEEDED: 'سهمیه یا اعتبار OpenAI کافی نیست.',
      AI_GEMINI_UNAVAILABLE: 'سرویس Gemini پاسخ معتبر نداد.',
      AI_OPENAI_UNAVAILABLE: 'سرویس OpenAI پاسخ معتبر نداد.',
      AI_PROVIDER_TEST_INVALID_RESPONSE: 'کلید پذیرفته شد، اما پاسخ آزمایشی در قالب معتبر نبود.',
    };
    console.error('[ai-settings] provider connection test failed', provider, code);
    return NextResponse.json({ ok: false, error: messages[code] || 'اتصال آزمایشی برقرار نشد؛ وضعیت کلید، مدل و دسترسی حساب را بررسی کنید.' }, { status: 502, headers: { 'Cache-Control': 'no-store, private' } });
  }
}
