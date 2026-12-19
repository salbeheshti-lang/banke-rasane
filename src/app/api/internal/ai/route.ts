import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function readSecrets() {
  try {
    const env = getCloudflareContext().env as {
      IMAGE_FETCH_PROXY_KEY?: string;
      DEEPSEEK_API_KEY?: string;
    };
    return {
      proxyKey: String(env?.IMAGE_FETCH_PROXY_KEY || '').trim(),
      deepseekKey: String(env?.DEEPSEEK_API_KEY || '').trim(),
    };
  } catch {
    return {
      proxyKey: String(process.env.IMAGE_FETCH_PROXY_KEY || '').trim(),
      deepseekKey: String(process.env.DEEPSEEK_API_KEY || '').trim(),
    };
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  if (!left || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

export async function POST(request: Request) {
  const { proxyKey, deepseekKey } = readSecrets();
  const suppliedKey = String(request.headers.get('x-image-fetch-key') || '');
  if (!proxyKey || !constantTimeEqual(suppliedKey, proxyKey)) {
    return NextResponse.json({ error: 'دسترسی به درگاه هوش مصنوعی مجاز نیست' }, { status: 401 });
  }
  if (!deepseekKey) {
    return NextResponse.json({ error: 'کلید سرویس هوش مصنوعی روی Worker تنظیم نشده است' }, { status: 503 });
  }

  let body: any;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: 'درخواست هوش مصنوعی معتبر نیست' }, { status: 400 }); }
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (!messages.length || messages.length > 12) {
    return NextResponse.json({ error: 'ساختار پیام‌های هوش مصنوعی معتبر نیست' }, { status: 400 });
  }
  let totalChars = 0;
  const safeMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
  for (const message of messages) {
    const role = message?.role;
    const content = message?.content;
    if (!['system', 'user', 'assistant'].includes(role) || typeof content !== 'string') {
      return NextResponse.json({ error: 'ساختار پیام هوش مصنوعی معتبر نیست' }, { status: 400 });
    }
    totalChars += content.length;
    if (content.length > 24_000 || totalChars > 40_000) {
      return NextResponse.json({ error: 'حجم اطلاعات برای تحلیل بیش از حد مجاز است' }, { status: 413 });
    }
    safeMessages.push({ role: role as 'system' | 'user' | 'assistant', content });
  }

  const requestedTokens = Number(body?.max_tokens);
  const maxTokens = Number.isFinite(requestedTokens) ? Math.min(5000, Math.max(256, Math.floor(requestedTokens))) : 3500;
  const requestedTemperature = Number(body?.temperature);
  const temperature = Number.isFinite(requestedTemperature) ? Math.min(1, Math.max(0, requestedTemperature)) : 0.1;
  const requestBody = {
    model: 'deepseek-chat',
    messages: safeMessages,
    temperature,
    max_tokens: maxTokens,
    response_format: { type: 'json_object' },
    stream: false,
  };

  try {
    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + deepseekKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(requestBody),
      cache: 'no-store',
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) {
      const status = response.status === 402 || response.status === 429 ? response.status : 502;
      return NextResponse.json({
        error: status === 402 || status === 429 ? 'سهمیه یا اعتبار سرویس هوش مصنوعی در دسترس نیست' : 'سرویس هوش مصنوعی پاسخ معتبر نداد',
        code: 'AI_PROVIDER_HTTP_' + response.status,
      }, { status });
    }
    const result = await response.json();
    if (!result?.choices?.[0]?.message?.content) {
      return NextResponse.json({ error: 'پاسخ مدل هوش مصنوعی خالی است', code: 'AI_PROVIDER_EMPTY_RESPONSE' }, { status: 502 });
    }
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'ارتباط با سرویس هوش مصنوعی برقرار نشد', code: 'AI_PROVIDER_UNAVAILABLE' }, { status: 502 });
  }
}
