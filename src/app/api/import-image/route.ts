import { NextRequest, NextResponse } from 'next/server';
import { gatePermissionAny, getApiBaseForRequest, getConfiguredApiBase } from '@/lib/server-auth';
import { fetchImageOnEdge } from '@/lib/edge-image-fetch';

async function fetchImageForRender(rawUrl: string) {
  const proxyUrl = String(process.env.IMAGE_FETCH_PROXY_URL || '').trim();
  const proxyKey = String(process.env.IMAGE_FETCH_PROXY_KEY || '').trim();
  if (!proxyUrl || !proxyKey) return fetchImageOnEdge(rawUrl);
  let endpoint: URL;
  try { endpoint = new URL(proxyUrl); } catch { throw Object.assign(new Error('نشانی سرویس دریافت تصویر معتبر نیست'), { statusCode: 503 }); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw Object.assign(new Error('نشانی سرویس دریافت تصویر امن نیست'), { statusCode: 503 });
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Image-Fetch-Key': proxyKey },
    body: JSON.stringify({ url: rawUrl }),
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw Object.assign(new Error(payload.error || 'دریافت تصویر از درگاه امن ناموفق بود'), { statusCode: response.status });
  }
  const mime = String(response.headers.get('x-image-mime') || response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const buffer = await response.arrayBuffer();
  if (!mime.startsWith('image/') || !buffer.byteLength || buffer.byteLength > 50 * 1024 * 1024) {
    throw Object.assign(new Error('پاسخ درگاه دریافت تصویر معتبر نیست'), { statusCode: 415 });
  }
  return { buffer, mime, sourceHost: 'cloudflare-image-fetch' };
}

export const runtime = 'nodejs';
export const maxDuration = 45;

/**
 * Image import proxy.
 *
 * Two modes:
 *  1. multipart/form-data (browser file upload) — forwarded as-is to the API
 *     service, which runs Sharp and returns the optimized data URL.
 *  2. JSON { url } (image link or Wikipedia/IMDb/Commons page URL) — the
 *     image is resolved and downloaded HERE, on the edge (Cloudflare Worker
 *     or Electron host), then the raw bytes are forwarded to the API service
 *     as multipart for Sharp optimization.
 *
 * WHY: The API service runs on Render, whose datacenter egress IPs are
 * rate-limited (403) by Wikimedia / Amazon CDNs. Downloading on the edge
 * uses residential/edge IPs that are not blocked, so image-by-link works
 * reliably in production. Sharp (native binding) stays on the API host.
 */
export async function POST(request: NextRequest) {
  // Authenticate up front so anonymous callers can't make the Worker fetch
  // arbitrary image URLs. The API service re-checks the same permission.
  const gate = await gatePermissionAny(request, 'add_shows', 'edit_shows');
  if (!gate.ok) {
    const error = gate.reason === 'unauthenticated'
      ? 'احراز هویت لازم است'
      : gate.reason === 'auth-service-unavailable'
        ? 'سرویس احراز هویت موقتاً در دسترس نیست؛ چند لحظه بعد دوباره تلاش کنید'
        : 'دسترسی غیرمجاز — حساب شما مجوز افزودن یا ویرایش برنامه را ندارد';
    return NextResponse.json({ error }, { status: gate.status });
  }

  // The image bytes are forwarded for Sharp optimization to the backend that
  // owns the session; a disallowed client-selected origin falls back to the
  // configured backend instead of a phantom 403 + forced logout.
  const apiBase = getApiBaseForRequest(request) || getConfiguredApiBase();
  if (!apiBase) {
    return NextResponse.json({ error: 'سرور API انتخاب‌شده مجاز نیست' }, { status: 403 });
  }

  const authorization = request.headers.get('authorization') || '';
  // Keep the ORIGINAL content-type value for forwarding. The multipart
  // `boundary` parameter is CASE-SENSITIVE: lowercasing the header (as the
  // old code did for the `includes()` check) rewrote the boundary to
  // lowercase while the body still used the original mixed-case boundary,
  // so the API service's formData() parser could not find it and EVERY
  // browser file upload failed with "فرم بارگذاری تصویر نامعتبر است".
  const contentTypeHeader = request.headers.get('content-type') || '';
  const contentType = contentTypeHeader.toLowerCase();

  try {
    // ── Mode 1: file upload (multipart) — forward verbatim to the API. ──
    if (contentType.includes('multipart/form-data')) {
      const body = await request.arrayBuffer();
      const upstream = await fetch(new URL('/api/import-image', apiBase).toString(), {
        method: 'POST',
        headers: {
          ...(authorization ? { authorization } : {}),
          'content-type': contentTypeHeader,
          // The API's multipart parser requires a fixed-length body; without
          // an explicit Content-Length the request is sent chunked and
          // req.formData() throws on it.
          'content-length': String(body.byteLength),
        },
        body,
        cache: 'no-store',
        redirect: 'manual',
        signal: AbortSignal.timeout(40_000),
      });
      const responseHeaders = new Headers({
        'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return new NextResponse(await upstream.arrayBuffer(), {
        status: upstream.status,
        headers: responseHeaders,
      });
    }

    // ── Mode 2: JSON { url } — fetch bytes on the edge, forward for Sharp. ──
    let body: any;
    try { body = await request.json(); } catch {
      return NextResponse.json({ error: 'درخواست تصویر نامعتبر است' }, { status: 400 });
    }
    const rawUrl = typeof body?.url === 'string' ? body.url : '';
    if (!rawUrl.trim()) {
      return NextResponse.json({ error: 'لینک تصویر الزامی است' }, { status: 400 });
    }

    // Resolve + download the image bytes HERE (edge), not on Render.
    let edgeResult;
    try {
      edgeResult = await fetchImageForRender(rawUrl);
    } catch (error: any) {
      const status = typeof error?.statusCode === 'number' ? error.statusCode : 502;
      return NextResponse.json(
        { error: error?.message || 'دریافت تصویر ناموفق بود' },
        { status },
      );
    }

    // Forward the raw bytes to the API service as a multipart upload so
    // Sharp runs there (native binding, not available in the Worker). Use a
    // filename with the correct extension so the API's file-type check passes
    // even if the multipart Content-Type header is dropped in transit.
    const ext = edgeResult.mime.includes('png') ? 'png'
      : edgeResult.mime.includes('webp') ? 'webp'
      : edgeResult.mime.includes('gif') ? 'gif'
      : edgeResult.mime.includes('svg') ? 'svg'
      : 'jpg';
    const formData = new FormData();
    formData.append('file', new Blob([edgeResult.buffer], { type: edgeResult.mime }), 'edge-image.' + ext);

    const upstream = await fetch(new URL('/api/import-image', apiBase).toString(), {
      method: 'POST',
      headers: {
        ...(authorization ? { authorization } : {}),
      },
      body: formData,
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(35_000),
    });

    const responseHeaders = new Headers({
      'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    return new NextResponse(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    return NextResponse.json(
      { error: timedOut ? 'دریافت و بهینه‌سازی تصویر بیش از حد طول کشید؛ دوباره تلاش کنید' : 'ارتباط با سرویس دریافت تصویر برقرار نشد' },
      { status: timedOut ? 504 : 502 },
    );
  }
}
