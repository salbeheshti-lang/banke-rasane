import { NextRequest, NextResponse } from 'next/server';
import { getCentralDatabase, authenticateCentralRequest, hasCentralPermission } from '@/lib/central-d1';
import { extractPublisherArticleText } from '@/lib/publisher-content-extractor';
import { fetchPublisherPage } from '@/lib/publisher-browser-fetch';

export const runtime = 'nodejs';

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

function fallbackExcerpt(body: any, reason: string, status = 0) {
  const cached = Number(body?.cachedAt || 0) > 0;
  return NextResponse.json({
    sourceUnavailable: true,
    source: String(body?.url || ''),
    title: String(body?.title || '').slice(0, 300),
    reason,
    previewText: String(body?.snippet || '').trim().slice(0, cached ? 6500 : 1800),
    previewKind: cached ? 'stale_cached_extraction' : 'search_excerpt',
    message: status
      ? 'صفحهٔ اصلی ناشر از سمت سرور قابل دریافت نبود (HTTP ' + status + '). فقط گزیدهٔ همان سرویس جست‌وجو برای بازبینی نمایش داده می‌شود؛ هیچ وابستگی‌ای به Firecrawl وجود ندارد.'
      : cached
        ? 'صفحهٔ اصلی ناشر در دسترس نبود؛ متن زیر از استخراج قبلی است و تازه نیست. فقط برای بررسی دستی از آن استفاده کنید.'
        : 'صفحهٔ اصلی ناشر از سمت سرور قابل دریافت نبود؛ فقط گزیدهٔ سرویس جست‌وجو نمایش داده می‌شود. مسیر دریافت متن مستقل از Firecrawl است.',
  });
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

  try {
    const response = await fetchPublisherPage(url.href, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(12000),
      cache: 'no-store',
      redirect: 'follow',
    }, fetch, true);
    if (!response.ok) return fallbackExcerpt({ ...body, url: url.href }, 'PUBLISHER_HTTP_' + response.status, response.status);

    const finalUrl = validatePublicHttpsUrl(response.url || url.href);
    const samePublisherHost = !!finalUrl && (finalUrl.hostname === url.hostname || finalUrl.hostname.endsWith('.' + url.hostname) || url.hostname.endsWith('.' + finalUrl.hostname));
    if (!samePublisherHost) {
      return fallbackExcerpt({ ...body, url: url.href }, 'PUBLISHER_REDIRECT_REJECTED');
    }
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      return fallbackExcerpt({ ...body, url: finalUrl.href }, 'PUBLISHER_CONTENT_TYPE_UNSUPPORTED');
    }

    const html = (await response.text()).slice(0, 2_000_000);
    const titleMatch = html.match(/<meta[^>]+(?:property|name)=["'](?:og:title|twitter:title)["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = String(titleMatch?.[1] || body?.title || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    const text = extractPublisherArticleText(html).trim().slice(0, 16000);
    if (text.length < 120) return fallbackExcerpt({ ...body, url: finalUrl.href, title }, 'PUBLISHER_TEXT_INSUFFICIENT');

    return NextResponse.json({
      title,
      url: finalUrl.href,
      text,
      source: 'publisher-direct',
      provider: 'direct-publisher-fetch',
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    const timeout = error instanceof Error && error.name === 'TimeoutError';
    console.warn('[decor-source-preview] direct publisher fetch failed', {
      hostname: url.hostname,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return fallbackExcerpt({ ...body, url: url.href }, timeout ? 'PUBLISHER_TIMEOUT' : 'PUBLISHER_FETCH_FAILED');
  }
}
