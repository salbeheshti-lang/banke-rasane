import { NextResponse } from 'next/server';
import { getCentralDatabase } from '@/lib/central-d1';
import { presignB2 } from '@/lib/central-b2';
import { getConfiguredApiBase } from '@/lib/server-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };
type MediaRow = { object_key: string; mime_type: string; media_type: string };

async function proxyRenderMedia(request: Request, id: string): Promise<Response> {
  try {
    // Render QA stores legacy media metadata in the Bun API service. The
    // Cloudflare-only D1 binding is intentionally absent on Render, so
    // /api/media/:id must proxy to the API service instead of returning 503.
    const upstreamUrl = new URL('/api/media/' + encodeURIComponent(id), getConfiguredApiBase());
    const headers = new Headers();
    for (const name of ['authorization', 'range', 'if-none-match']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const upstream = await fetch(upstreamUrl, {
      method: 'GET',
      headers,
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    const responseHeaders = new Headers();
    for (const name of [
      'content-type', 'content-disposition', 'cache-control',
      'accept-ranges', 'content-range', 'etag', 'last-modified',
      'x-content-type-options',
    ]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  } catch {
    return NextResponse.json({ error: 'دریافت تصویر از سرویس رسانهٔ Render ناموفق بود' }, { status: 502 });
  }
}

export async function GET(request: Request, context: Context) {
  const { id } = await context.params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return NextResponse.json({ error: 'شناسه رسانه معتبر نیست' }, { status: 400 });
  }
  const db = await getCentralDatabase();
  if (!db) return proxyRenderMedia(request, id);
  const media = await db.prepare(
    "SELECT object_key, mime_type, media_type FROM media_objects WHERE id = ? AND media_type IN ('image','images','video','videos','social-videos') AND deleted_at IS NULL LIMIT 1",
  ).bind(id).first<MediaRow>();
  if (!media) return NextResponse.json({ error: 'تصویر پیدا نشد' }, { status: 404 });
  try {
    const signedUrl = await presignB2('GET', media.object_key, '', '', ['video', 'videos', 'social-videos'].includes(media.media_type) ? 3600 : 300);
    return NextResponse.redirect(signedUrl, {
      status: 302,
      headers: {
        'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return NextResponse.json({ error: 'دریافت تصویر از فضای رسانه ناموفق بود' }, { status: 503 });
  }
}
