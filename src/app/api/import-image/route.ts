import { NextRequest, NextResponse } from 'next/server';
import { gatePermissionAny, getSameOriginApiHeaders, getSameOriginApiUrl } from '@/lib/server-auth';
import { fetchImageOnEdge } from '@/lib/edge-image-fetch';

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

  const apiHeaders = getSameOriginApiHeaders(request);
  const contentType = (request.headers.get('content-type') || '').toLowerCase();

  try {
    // ── Mode 1: file upload (multipart) — forward verbatim to the API. ──
    if (contentType.includes('multipart/form-data')) {
      const uploadHeaders = new Headers(apiHeaders);
      uploadHeaders.set('content-type', contentType);
      const upstream = await fetch(getSameOriginApiUrl(request, 'import-image'), {
        method: 'POST',
        headers: uploadHeaders,
        body: await request.arrayBuffer(),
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
      edgeResult = await fetchImageOnEdge(rawUrl);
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

    const upstream = await fetch(getSameOriginApiUrl(request, 'import-image'), {
      method: 'POST',
      headers: apiHeaders,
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
