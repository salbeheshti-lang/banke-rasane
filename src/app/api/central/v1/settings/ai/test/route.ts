import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { getAiProviderKey, requestExternalAiVisionJson } from '@/lib/ai-provider-secrets';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { recordCentralProviderUsage, recordCentralWorkersAiUsage } from '@/lib/central-ai-usage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  if (user.role !== 'manager' && (user.role !== 'admin' || !hasCentralPermission(user, 'manage_ai_models'))) {
    return NextResponse.json({ error: 'مجوز مدیریت مدل‌های هوش مصنوعی لازم است' }, { status: 403 });
  }
  const usageActor = { id: user.id, username: user.username, role: user.role === 'manager' ? 'manager' as const : 'admin' as const };
  let body: any;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'درخواست نامعتبر است' }, { status: 400 }); }
  const provider = body?.provider;
  if (provider === 'moondream-workers-ai' || provider === 'mistral-workers-ai') {
    try {
      const env = getCloudflareContext().env as Record<string, any>;
      if (!env.AI || typeof env.AI.run !== 'function') return NextResponse.json({ ok: false, error: 'اتصال Cloudflare Workers AI در این Worker فعال نیست.' }, { status: 503 });
      const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=';
      const model = provider === 'moondream-workers-ai' ? '@cf/moondream/moondream3.1-9B-A2B' : '@cf/mistralai/mistral-small-3.1-24b-instruct';
      const result = provider === 'moondream-workers-ai'
        ? await env.AI.run(model, { task: 'query', image: testImage, question: 'فقط JSON معتبر با کلید ok و مقدار true برگردان.', reasoning: false, max_tokens: 128, temperature: 0 })
        : await env.AI.run(model, { messages: [{ role: 'user', content: [{ type: 'text', text: 'فقط JSON معتبر با کلید ok و مقدار true برگردان.' }, { type: 'image_url', image_url: { url: testImage } }] }], max_tokens: 128, temperature: 0 });
      await recordCentralWorkersAiUsage(db, usageActor, model, result?.usage, 'ai-provider-connection-test');
      const responseText = typeof result?.answer === 'string' ? result.answer : typeof result?.response === 'string' ? result.response : result?.choices?.[0]?.message?.content;
      if (typeof responseText !== 'string' || !responseText.trim()) throw new Error('DECOR_FALLBACK_TEST_EMPTY_RESPONSE');
      return NextResponse.json({ ok: true, provider, model, vision: true }, { headers: { 'Cache-Control': 'no-store, private' } });
    } catch (error) {
      console.error('[ai-settings] decor fallback test failed', provider, error instanceof Error ? error.message.slice(0, 160) : 'unknown');
      return NextResponse.json({ ok: false, error: 'آزمون مدل جایگزین ناموفق بود؛ سهمیه روزانه Cloudflare یا دسترسی مدل را بررسی کنید.' }, { status: 502 });
    }
  }
  if (provider === 'qwen-workers-ai') {
    try {
      const env = getCloudflareContext().env as Record<string, any>;
      if (!env.AI || typeof env.AI.run !== 'function') return NextResponse.json({ ok: false, error: 'اتصال Cloudflare Workers AI در این Worker فعال نیست.' }, { status: 503 });
      const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=';
      const result = await env.AI.run('@cf/qwen/qwen3.8-27b', {
        messages: [{ role: 'user', content: [
          { type: 'text', text: 'این آزمون اتصال بینایی است. تصویر آزمایشی را دریافت کن و فقط JSON معتبر با کلید ok و مقدار true برگردان.' },
          { type: 'image_url', image_url: { url: testImage } },
        ] }],
        max_tokens: 128,
        temperature: 0,
      });
      await recordCentralWorkersAiUsage(db, usageActor, '@cf/qwen/qwen3.8-27b', result?.usage, 'ai-provider-connection-test');
      const responseText = typeof result?.response === 'string' ? result.response : result?.choices?.[0]?.message?.content;
      if (typeof responseText !== 'string' || !responseText.trim()) throw new Error('QWEN_WORKERS_AI_TEST_EMPTY_RESPONSE');
      return NextResponse.json({ ok: true, provider, model: '@cf/qwen/qwen3.8-27b', vision: true }, { headers: { 'Cache-Control': 'no-store, private' } });
    } catch (error) {
      console.error('[ai-settings] Cloudflare Qwen vision test failed', error instanceof Error ? error.message.slice(0, 180) : 'unknown');
      return NextResponse.json({ ok: false, error: 'آزمون تصویری Qwen روی Cloudflare ناموفق بود؛ سهمیه روزانه و دسترسی مدل را بررسی کنید.' }, { status: 502 });
    }
  }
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
    try { await recordCentralProviderUsage(db, usageActor, provider, result.model, result.usage, 'ai-provider-connection-test'); }
    catch (meterError) { console.warn('[ai-settings] external provider test metering failed', provider, meterError instanceof Error ? meterError.message : 'unknown'); }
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
