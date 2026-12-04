import { NextRequest, NextResponse } from 'next/server';
import { gatePermissionAny, getApiBaseForRequest } from '@/lib/server-auth';
import { fetchImageOnEdge } from '@/lib/edge-image-fetch';

export const runtime = 'nodejs';
export const maxDuration = 45;

async function readBodyWithinLimit(request: NextRequest, maxBytes: number): Promise<ArrayBuffer | null> {
  const reader = request.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new ArrayBuffer(total);
  const view = new Uint8Array(body);
  let offset = 0;
  for (const chunk of chunks) {
    view.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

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
  const requestId = request.headers.get('x-request-id') || request.headers.get('cf-ray') || 'none';
  // Authenticate up front so anonymous callers can't make the Worker fetch
  // arbitrary image URLs. The API service re-checks the same permission.
  const gate = await gatePermissionAny(request, 'add_shows', 'edit_shows');
  if (!gate.ok) {
    const error = gate.reason === 'unauthenticated'
      ? 'احراز هویت لازم است'
      : gate.reason === 'auth-service-unavailable'
        ? 'سرویس احراز هویت موقتاً در دسترس نیست؛ چند لحظه بعد دوباره تلاش کنید'
        : 'دسترسی غیرمجاز — حساب شما مجوز افزودن یا ویرایش برنامه را ندارد';
    console.warn('[image-import] stage=auth_gate status=' + gate.status + ' request_id=' + requestId);
    return NextResponse.json({ error }, { status: gate.status });
  }

  const authorization = request.headers.get('authorization') || '';
  const contentType = (request.headers.get('content-type') || '').toLowerCase();

  try {
    const apiBase = getApiBaseForRequest(request);
    if (!apiBase) {
      console.warn('[image-import] stage=resolve_api_base status=403 request_id=' + requestId);
      return NextResponse.json({ error: 'سرور API انتخاب‌شده مجاز نیست' }, { status: 403 });
    }
    // ── Mode 1: file upload (multipart) — forward verbatim to the API. ──
    if (contentType.includes('multipart/form-data')) {
      const declaredBytes = Number(request.headers.get('content-length') || 0);
      if (declaredBytes > 26 * 1024 * 1024) {
        return NextResponse.json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, { status: 413 });
      }
      const uploadBytes = await readBodyWithinLimit(request, 26 * 1024 * 1024);
      if (!uploadBytes) {
        return NextResponse.json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, { status: 413 });
      }
      const upstream = await fetch(new URL('/api/import-image', apiBase).toString(), {
        method: 'POST',
        headers: {
          ...(authorization ? { authorization } : {}),
          'content-type': contentType,
        },
        body: uploadBytes,
        cache: 'no-store',
        redirect: 'manual',
        signal: AbortSignal.timeout(40_000),
      });
      console.info('[image-import] mode=multipart stage=api_optimize status=' + upstream.status +
        ' request_bytes=' + uploadBytes.byteLength + ' request_id=' + requestId);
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
      const errorName = error instanceof Error ? error.name : 'unknown';
      console.warn('[image-import] stage=edge_fetch status=' + status + ' error=' + errorName + ' request_id=' + requestId);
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

    console.info('[image-import] mode=url stage=api_optimize status=' + upstream.status +
      ' source_bytes=' + edgeResult.buffer.byteLength + ' request_id=' + requestId);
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
    const errorName = error instanceof Error ? error.name : 'unknown';
    console.warn('[image-import] stage=proxy error=' + errorName + ' request_id=' + requestId);
    return NextResponse.json(
      { error: timedOut ? 'دریافت و بهینه‌سازی تصویر بیش از حد طول کشید؛ دوباره تلاش کنید' : 'ارتباط با سرویس دریافت تصویر برقرار نشد' },
      { status: timedOut ? 504 : 502 },
    );
  }
}
