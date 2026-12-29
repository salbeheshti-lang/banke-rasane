import { NextRequest, NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { b2Head, getB2ProviderErrorDetails, listB2Objects, presignB2 } from '@/lib/central-b2';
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

async function legacyMediaProbe(request: NextRequest, id: string): Promise<Response> {
  if (isCloudflareRuntime()) {
    return NextResponse.json({ error: 'فضای رسانه مرکزی در D1 پیکربندی نشده است' }, { status: 503 });
  }
  const apiBase = getApiBaseForRequest(request) || getConfiguredApiBase();
  const upstreamUrl = new URL('/api/media/' + encodeURIComponent(id), apiBase);
  const headers = new Headers();
  for (const name of ['authorization', 'if-none-match', 'if-modified-since']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('Range', 'bytes=0-0');
  try {
    const upstream = await fetch(upstreamUrl, { method: 'GET', headers, cache: 'no-store', redirect: 'manual' });
    const responseHeaders = copyHeaders(upstream.headers);
    await upstream.body?.cancel().catch(() => {});
    return new Response(null, { status: upstream.status, headers: responseHeaders });
  } catch {
    return NextResponse.json({ error: 'Media service is unavailable' }, { status: 503 });
  }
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


let legacyVideoInventoryCache: { expiresAt: number; objects: Awaited<ReturnType<typeof listB2Objects>>['objects'] } | null = null;

async function recoverLegacyVideo(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>, id: string): Promise<MediaRow | null> {
  const show = await db.prepare('SELECT num FROM shows WHERE videos LIKE ? LIMIT 1')
    .bind('%' + id + '%').first<{ num: number }>();
  if (!show) return null;

  // Older uploads can remain in B2 after their D1 media_objects row was lost
  // during migration. Search only the video namespaces and require the UUID
  // to be the exact basename; never accept a caller-supplied object key.
  const candidateKeys = ['media/videos/' + id + '.mp4', 'media/videos/' + id + '.webm'];
  let objectKey = '';
  let metadata: Awaited<ReturnType<typeof b2Head>> = null;
  for (const key of candidateKeys) {
    const found = await b2Head(key);
    if (found) { objectKey = key; metadata = found; break; }
  }
  if (!metadata) {
    const inventory = legacyVideoInventoryCache && legacyVideoInventoryCache.expiresAt > Date.now()
      ? { objects: legacyVideoInventoryCache.objects, complete: true }
      : await listB2Objects('', 10000);
    if (!inventory.complete) throw new Error('B2_LIST_OBJECTS_INCOMPLETE');
    legacyVideoInventoryCache = { expiresAt: Date.now() + 60_000, objects: inventory.objects };
    const object = inventory.objects.find(item => {
      const name = item.key.split('/').pop() || '';
      return name.replace(/\.[^.]+$/, '') === id;
    }) || inventory.objects.find(item =>
      item.key.includes(id) && /\.(?:mp4|webm|mov|m4v|avi|mkv)$/i.test(item.key),
    );
    if (!object) return null;
    const found = await b2Head(object.key);
    if (!found || found.size !== object.size) return null;
    objectKey = object.key;
    metadata = found;
  }
  if (!metadata || metadata.size <= 0 || metadata.size > 200 * 1024 * 1024) return null;
  const extension = (objectKey.split('.').pop() || '').toLowerCase();
  const inferredMime: Record<string, string> = {
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v',
    avi: 'video/x-msvideo', mkv: 'video/x-matroska',
  };
  const mime = (metadata.mime || '').split(';')[0].trim().toLowerCase();
  const resolvedMime = mime.startsWith('video/') ? mime : inferredMime[extension];
  if (!resolvedMime) return null;

  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    "INSERT OR IGNORE INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at, show_num) VALUES (?, ?, 'videos', ?, ?, ?, 0, ?, NULL, ?)",
  ).bind(id, objectKey, resolvedMime, metadata.size, metadata.checksum || '', now, Number(show.num)).run();
  return db.prepare(
    "SELECT object_key, mime_type, media_type, size_bytes FROM media_objects WHERE id = ? AND deleted_at IS NULL LIMIT 1",
  ).bind(id).first<MediaRow>();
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
  let resolvedMedia = media;
  if (!resolvedMedia) {
    try {
      resolvedMedia = await recoverLegacyVideo(db, id);
    } catch (error) {
      const code = error instanceof Error
        ? error.message.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 120) || 'RECOVERY_FAILED'
        : 'UNKNOWN_ERROR';
      console.error('[central-media] legacy video recovery failed', code);
      return NextResponse.json({ error: 'بررسی آرشیو ویدیوی قدیمی ناموفق بود', code }, { status: 503 });
    }
  }
  if (!resolvedMedia) return NextResponse.json({ error: 'فایل پیدا نشد' }, { status: 404 });
  const activeMedia = resolvedMedia;

  const privateCategory = ['documents', 'pdf', 'backups'].includes(activeMedia.media_type);
  if (privateCategory) {
    const user = await authenticateCentralRequest(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'manager' && !(user.role === 'admin' && user.isSuperAdmin)) {
      return NextResponse.json({ error: 'دسترسی به اسناد و نسخه‌های پشتیبان فقط برای مدیر مجاز است' }, { status: 403 });
    }
  }

  try {
    const signedUrl = await presignB2('GET', activeMedia.object_key, '', '', 600);
    const range = request.headers.get('range');
    const stored = await fetch(signedUrl, {
      headers: range ? { Range: range } : undefined,
      signal: AbortSignal.timeout(30000),
    });
    if (!stored.ok && stored.status !== 206) {
      const details = await getB2ProviderErrorDetails(stored, 'READ_GET');
      console.error('[central-media] B2 read rejected', { operation: details.operation, status: details.status, code: details.code, providerMessage: details.providerMessage, requestId: details.requestId });
      await stored.body?.cancel().catch(() => {});
      return NextResponse.json({ error: stored.status === 404 ? 'فایل پیدا نشد' : 'دریافت رسانه از B2 ناموفق بود' }, { status: stored.status === 404 ? 404 : 503 });
    }
    const headers = copyHeaders(stored.headers);
    const fileName = activeMedia.object_key.split('/').pop() || id;
    headers.set('Content-Type', activeMedia.mime_type);
    headers.set('Content-Disposition', (privateCategory ? 'attachment' : 'inline') + '; filename="' + fileName.replace(/["\\\\]/g, '_') + '"');
    if (privateCategory) {
      headers.set('Cache-Control', 'private, no-store');
    } else {
      // Public image/video IDs are immutable. Workers Cache handles byte-range
      // requests by slicing the cached full response; do not vary the cache key
      // on Range or mark public media responses private.
      headers.set('Cache-Control', 'public, max-age=60, s-maxage=300');
    }
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Accept-Ranges', 'bytes');
    return new Response(stored.body, { status: stored.status, headers });
  } catch (error) {
    console.error('[central-media] read failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'دریافت رسانه از فضای B2 ناموفق بود' }, { status: 503 });
  }
}

export async function HEAD(request: NextRequest, context: Context) {
  const { id } = await context.params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return new Response(null, { status: 400 });
  }
  const db = await getCentralDatabase();
  if (!db) return legacyMediaProbe(request, id);

  // HEAD is a bounded read probe: b2Head issues a presigned one-byte Range
  // request and cancels the response body after its headers, so a 200 response
  // from a provider that ignores Range never downloads the complete media file.
  const media = await db.prepare(
    `SELECT object_key, mime_type, media_type, size_bytes FROM media_objects WHERE id = ? AND deleted_at IS NULL AND (media_type IN ('image','images','video','videos','social-videos') OR media_type IN ('documents','pdf','backups')) LIMIT 1`,
  ).bind(id).first<MediaRow>();
  if (!media) return new Response(null, { status: 404 });

  const privateCategory = ['documents', 'pdf', 'backups'].includes(media.media_type);
  if (privateCategory) {
    const user = await authenticateCentralRequest(request);
    if (!user) return new Response(null, { status: 401 });
    if (user.role !== 'manager' && !(user.role === 'admin' && user.isSuperAdmin)) {
      return new Response(null, { status: 403 });
    }
  }

  try {
    const metadata = await b2Head(media.object_key);
    if (!metadata) return new Response(null, { status: 404 });
    if (Number(metadata.size) !== Number(media.size_bytes)) {
      console.error('[central-media] bounded B2 probe size mismatch', { id, expected: media.size_bytes, actual: metadata.size });
      return new Response(null, { status: 503 });
    }
    const headers = new Headers({
      'Content-Type': media.mime_type,
      'Content-Length': String(metadata.size),
      'Accept-Ranges': 'bytes',
      'Cache-Control': privateCategory ? 'private, no-store' : 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return new Response(null, { status: 200, headers });
  } catch (error) {
    console.error('[central-media] bounded B2 probe failed', error instanceof Error ? error.name : 'UnknownError');
    return new Response(null, { status: 503 });
  }
}

