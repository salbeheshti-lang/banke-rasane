import { NextRequest, NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';

function getFirecrawlKey(): string {
  try {
    const env = getCloudflareContext().env as Record<string, unknown>;
    const value = env.FIRECRAWL_API_KEY;
    if (typeof value === 'string' && value.trim()) return value.trim();
  } catch { /* local runtime fallback */ }
  return String(process.env.FIRECRAWL_API_KEY || '').trim();
}

function validatePublicHttpsUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !url.hostname.includes('.') || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':') ||
        /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) return null;
    return url;
  } catch { return null; }
}

export async function POST(request: NextRequest) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه دادهٔ مرکزی در دسترس نیست.' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'ابتدا وارد حساب شوید.' }, { status: 401 });
  if (user.role !== 'manager' && !(user.role === 'admin' && hasCentralPermission(user, 'edit_shows'))) {
    return NextResponse.json({ error: 'دریافت متن منابع دکور فقط برای مدیر و ادمین مجاز است.' }, { status: 403 });
  }

  let body: any;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'درخواست نامعتبر است.' }, { status: 400 }); }
  const url = validatePublicHttpsUrl(String(body?.url || '').trim());
  if (!url) return NextResponse.json({ error: 'نشانی منبع معتبر و عمومی نیست.' }, { status: 400 });

  const apiKey = getFirecrawlKey();
  if (!apiKey) {
    return NextResponse.json({
      sourceUnavailable: true,
      source: url.href,
      title: String(body?.title || '').slice(0, 300),
      reason: 'FIRECRAWL_NOT_CONFIGURED',
      previewText: String(body?.snippet || '').trim().slice(0, body?.cachedAt ? 6500 : 1800),
      previewKind: body?.cachedAt ? 'stale_cached_extraction' : 'search_excerpt',
      message: body?.cachedAt
        ? 'کلید Firecrawl در این محیط تنظیم نشده است؛ متن زیر از استخراج قبلی ذخیره شده و تازه نیست. فقط برای بررسی دستی از آن استفاده کنید.'
        : 'کلید Firecrawl تنظیم نشده است؛ فقط گزیدهٔ موتور جست‌وجو نمایش داده می‌شود، نه متن کامل مقاله.',
    });
  }

  try {
    const response = await fetch('https://api.firecrawl.dev/v2/scrape', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ url: url.href, formats: ['markdown'], onlyMainContent: true }),
      signal: AbortSignal.timeout(45000),
      cache: 'no-store',
    });
    const payload: any = await response.json().catch(() => ({}));
    if (!response.ok) {
      const providerMessage = String(payload?.error || payload?.message || 'واکشی متن ناشر ناموفق بود.');
      if (response.status === 402) {
        return NextResponse.json({
          sourceUnavailable: true,
          source: url.href,
          title: String(body?.title || '').slice(0, 300),
          reason: 'FIRECRAWL_HTTP_402',
          previewText: String(body?.snippet || '').trim().slice(0, body?.cachedAt ? 6500 : 1800),
          previewKind: body?.cachedAt ? 'stale_cached_extraction' : 'search_excerpt',
          message: body?.cachedAt
            ? 'اعتبار Firecrawl کافی نیست؛ متن زیر از استخراج قبلی ذخیره شده و تازه نیست. آن را فقط برای بررسی دستی ببینید و برای نسخهٔ به‌روز، منبع اصلی را باز کنید.'
            : 'اعتبار Firecrawl کافی نیست؛ فقط گزیده‌ای که موتور جست‌وجو قبلاً برگردانده نمایش داده می‌شود، نه متن کامل مقاله. برای متن کامل، منبع اصلی را باز کنید.',
        });
      }
      return NextResponse.json({ error: providerMessage }, { status: 502 });
    }
    const data = payload?.data || payload;
    const markdown = String(data?.markdown || data?.content || '').trim().slice(0, 16000);
    if (!markdown) return NextResponse.json({ error: 'ناشر متن قابل‌استخراجی ارائه نکرد؛ منبع اصلی را در وب‌سایت ناشر باز کنید.' }, { status: 422 });
    return NextResponse.json({
      title: String(data?.metadata?.title || body?.title || '').slice(0, 300),
      url: url.href,
      text: markdown,
      source: 'firecrawl',
    });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error && error.name === 'TimeoutError'
        ? 'واکشی متن ناشر بیش از زمان مجاز طول کشید.'
        : 'ارتباط با سرویس واکشی متن برقرار نشد.',
    }, { status: 502 });
  }
}
