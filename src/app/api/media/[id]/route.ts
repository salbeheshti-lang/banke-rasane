import { NextRequest, NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { classifyB2ProviderError, getB2ProviderDiagnostic, presignB2, throwB2ResponseError } from '@/lib/central-b2';
import { getApiBaseForRequest, getConfiguredApiBase } from '@/lib/server-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };
type MediaRow = { object_key: string; mime_type: string; media_type: string; size_bytes: number };

function isCloudflareRuntime(): boolean {
  try { getCloudflareContext(); return true; }
  catch { return false; }
}

function copyHeaders(source: Headers): Headers {
  const headers = new Headers();
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

async function legacyMedia(request: NextRequest, id: string): Promise<Response> {
  if (isCloudflareRuntime()) {
    return NextResponse.json({ error: 'فضای رسانه مرکزی در D1 پیکربندی نشده است' }, { status: 503 });
  }
  const apiBase = getApiBaseForRequest(request) || getConfiguredApiBase();
  const upstreamUrl = new URL('/api/media/' + encodeURIComponent(id), apiBase);
  const headers = new Headers();
  for (const name of ['authorization', 'range', 'if-none-match', 'if-modified-since']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  try {
    const upstream = await fetch(upstreamUrl, { method: 'GET', headers, cache: 'no-store', redirect: 'manual' });
    const responseHeaders = copyHeaders(upstream.headers);
    for (const name of ['content-disposition', 'cache-control']) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return NextResponse.json({ error: 'Media service is unavailable' }, { status: 503 });
  }
}

export async function GET(request: NextRequest, context: Context) {
  const { id } = await context.params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return NextResponse.json({ error: 'شناسه رسانه معتبر نیست' }, { status: 400 });
  }
  const db = await getCentralDatabase();
  if (!db) return legacyMedia(request, id);

  const media = await db.prepare(
    `SELECT object_key, mime_type, media_type, size_bytes FROM media_objects WHERE id = ? AND deleted_at IS NULL AND (media_type IN ('image','images','video','videos','social-videos') OR media_type IN ('documents','pdf','backups')) LIMIT 1`,
  ).bind(id).first<MediaRow>();
  if (!media) return NextResponse.json({ error: 'فایل پیدا نشد' }, { status: 404 });

  const privateCategory = ['documents', 'pdf', 'backups'].includes(media.media_type);
  if (privateCategory) {
    const user = await authenticateCentralRequest(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'manager' && !(user.role === 'admin' && user.isSuperAdmin)) {
      return NextResponse.json({ error: 'دسترسی به اسناد و نسخه‌های پشتیبان فقط برای مدیر مجاز است' }, { status: 403 });
    }
  }

  try {
    const signedUrl = await presignB2('GET', media.object_key, '', '', 600);
    const range = request.headers.get('range');
    const stored = await fetch(signedUrl, {
      headers: range ? { Range: range } : undefined,
      signal: AbortSignal.timeout(30000),
    });
    if (!stored.ok && stored.status !== 206) await throwB2ResponseError(stored, 'read');
    const headers = copyHeaders(stored.headers);
    const fileName = media.object_key.split('/').pop() || id;
    headers.set('Content-Type', media.mime_type);
    headers.set('Content-Disposition', (privateCategory ? 'attachment' : 'inline') + '; filename="' + fileName.replace(/["\\\\]/g, '_') + '"');
    headers.set('Cache-Control', privateCategory ? 'private, no-store' : 'private, max-age=3600');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Accept-Ranges', 'bytes');
    return new Response(stored.body, { status: stored.status, headers });
  } catch (error) {
    const diagnostic = getB2ProviderDiagnostic(error);
    const code = classifyB2ProviderError(error) || (error instanceof TypeError ? 'B2_NETWORK_ERROR' : 'B2_READ_FAILED');
    console.error('[central-media] read failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      code,
      ...diagnostic,
    });
    return NextResponse.json({
      error: code === 'B2_ACCESS_DENIED'
        ? 'کلید Backblaze مجوز خواندن این فایل را ندارد؛ دسترسی readFiles را بررسی کنید.'
        : 'دریافت رسانه از فضای B2 ناموفق بود',
      code,
      diagnostic,
    }, { status: diagnostic?.providerStatus === 404 ? 404 : 503 });
  }
}
