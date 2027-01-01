import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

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

function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (String.fromCharCode(...bytes.slice(0, 6)) === 'GIF87a' || String.fromCharCode(...bytes.slice(0, 6)) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp' && /^(?:avif|avis)$/.test(String.fromCharCode(...bytes.slice(8, 12)))) return 'image/avif';
  return null;
}

async function readLimitedBody(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error('IMAGE_TOO_LARGE');
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel();
        throw new Error('IMAGE_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export async function POST(request: NextRequest) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه دادهٔ مرکزی در دسترس نیست.' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'ابتدا وارد حساب شوید.' }, { status: 401 });
  if (user.role !== 'manager' && !(user.role === 'admin' && hasCentralPermission(user, 'edit_shows'))) {
    return NextResponse.json({ error: 'پیش‌نمایش تصاویر دکور فقط برای مدیر و ادمین مجاز است.' }, { status: 403 });
  }

  let body: any;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'درخواست نامعتبر است.' }, { status: 400 }); }
  const sourceUrl = validatePublicHttpsUrl(String(body?.url || '').trim());
  if (!sourceUrl) return NextResponse.json({ error: 'نشانی تصویر معتبر و عمومی نیست.' }, { status: 400 });
  const sourcePageUrl = validatePublicHttpsUrl(String(body?.sourceUrl || '').trim());

  try {
    const requestHeaders: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    };
    if (sourcePageUrl) requestHeaders.Referer = sourcePageUrl.href;
    const response = await fetch(sourceUrl.href, {
      headers: requestHeaders,
      signal: AbortSignal.timeout(12000),
      cache: 'no-store',
      redirect: 'follow',
    });
    if (!response.ok) {
      console.warn('[decor-image-preview] upstream_http_error', { hostname: sourceUrl.hostname, status: response.status });
      return NextResponse.json({ error: 'سرور تصویر درخواست را نپذیرفت (HTTP ' + response.status + ').' }, { status: 502 });
    }

    const finalUrl = validatePublicHttpsUrl(response.url || sourceUrl.href);
    if (!finalUrl) return NextResponse.json({ error: 'مسیر تغییرمسیر تصویر معتبر نیست.' }, { status: 502 });

    const declaredContentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > MAX_IMAGE_BYTES) {
      return NextResponse.json({ error: 'حجم تصویر برای پیش‌نمایش بیش از حد مجاز است.' }, { status: 413 });
    }

    const bytes = await readLimitedBody(response);
    if (!bytes.byteLength) return NextResponse.json({ error: 'فایل تصویر خالی است.' }, { status: 422 });
    const contentType = ALLOWED_IMAGE_TYPES.has(declaredContentType) ? declaredContentType : sniffImageType(bytes);
    if (!contentType) return NextResponse.json({ error: 'نشانی انتخاب‌شده فایل تصویری قابل‌نمایش ارائه نکرد.' }, { status: 415 });
    console.info('[decor-image-preview] served', { hostname: finalUrl.hostname, contentType, bytes: bytes.byteLength });
    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    return new NextResponse(body, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    console.warn('[decor-image-preview] fetch_failed', { hostname: sourceUrl.hostname, errorName: error instanceof Error ? error.name : 'UnknownError', reason: message === 'IMAGE_TOO_LARGE' ? 'IMAGE_TOO_LARGE' : 'UPSTREAM_FETCH_FAILED' });
    const timeout = error instanceof Error && error.name === 'TimeoutError';
    return NextResponse.json({
      error: message === 'IMAGE_TOO_LARGE'
        ? 'حجم تصویر برای پیش‌نمایش بیش از حد مجاز است.'
        : timeout
          ? 'دریافت تصویر برای پیش‌نمایش بیش از زمان مجاز طول کشید.'
          : 'دریافت تصویر از میزبان منبع ناموفق بود.',
    }, { status: message === 'IMAGE_TOO_LARGE' ? 413 : 502 });
  }
}
