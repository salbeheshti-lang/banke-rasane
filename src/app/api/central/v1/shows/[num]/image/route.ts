import { NextResponse } from 'next/server';
import { getCentralDatabase } from '@/lib/central-d1';
import { presignB2 } from '@/lib/central-b2';
import { fetchImageOnEdge } from '@/lib/edge-image-fetch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ num: string }> };
type MediaRow = { object_key: string; mime_type: string; size_bytes: number };

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}
function parseArray(value: unknown): string[] {
  let parsed: unknown = value;
  if (typeof value === 'string' && value.trim()) {
    try { parsed = JSON.parse(value); } catch { parsed = value.trim(); }
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  return entries.flatMap((item): string[] => {
    if (typeof item === 'string' && item.trim()) return [item.trim()];
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      const reference = [record.url, record.src, record.reference, record.mediaUrl, record.media_url, record.id]
        .find(candidate => typeof candidate === 'string' && candidate.trim());
      return typeof reference === 'string' ? [reference.trim()] : [];
    }
    return [];
  });
}
function imageMime(bytes: Uint8Array, declared: string): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v)) return 'image/png';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(new TextDecoder().decode(bytes.subarray(0,6)))) return 'image/gif';
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0,4)) === 'RIFF' && new TextDecoder().decode(bytes.subarray(8,12)) === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4,12)).startsWith('ftypavif')) return 'image/avif';
  return /^image\//i.test(declared) ? declared : '';
}
async function mediaResponse(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>, idOrKey: string) {
  const media = await db.prepare(
    "SELECT object_key, mime_type, size_bytes FROM media_objects WHERE deleted_at IS NULL AND media_type IN ('image','images') AND (id = ? OR object_key = ?) LIMIT 1",
  ).bind(idOrKey, idOrKey).first<MediaRow>();
  if (!media || !Number.isSafeInteger(Number(media.size_bytes)) || Number(media.size_bytes) <= 0 ||
      Number(media.size_bytes) > 20 * 1024 * 1024) return null;
  // Return image bytes through this same-origin route instead of redirecting
  // the canvas preview to B2. A cross-origin redirect without bucket CORS
  // makes an otherwise valid programme poster look like a missing image.
  const url = await presignB2('GET', media.object_key, '', '', 120);
  const response = await fetch(url, { signal: AbortSignal.timeout(20000), cache: 'no-store' }).catch(() => null);
  if (!response?.ok || !response.body) return null;
  const declared = (response.headers.get('content-type') || media.mime_type || '').split(';')[0].trim();
  const length = Number(response.headers.get('content-length') || 0);
  if (length > 20 * 1024 * 1024) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  const mime = imageMime(bytes, declared);
  if (!bytes.byteLength || bytes.byteLength > 20 * 1024 * 1024 || !mime) return null;
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** Serve only artwork references already stored on the selected archive row. */
export async function GET(request: Request, context: Context) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const { num: rawNum } = await context.params;
  const num = Number(rawNum);
  if (!Number.isSafeInteger(num) || num < 1) return fail('شماره برنامه معتبر نیست', 400);

  const show = await db.prepare('SELECT image_key, program_images, images FROM shows WHERE num = ? LIMIT 1')
    .bind(num).first<{ image_key: string; program_images: unknown; images: unknown }>();
  if (!show) return fail('برنامه پیدا نشد', 404);

  const mediaReferenceId = (value: string): string => {
    const trimmed = value.trim();
    if (/^[0-9a-f-]{36}$/i.test(trimmed)) return trimmed;
    try {
      const segments = new URL(trimmed, request.url).pathname.split('/').filter(Boolean);
      const apiIndex = segments.findIndex((segment, index) => segment === 'api' && segments[index + 1] === 'media');
      const id = apiIndex >= 0 ? segments[apiIndex + 2] : '';
      return /^[0-9a-f-]{36}$/i.test(id) ? id : '';
    } catch { return ''; }
  };
  const imageKey = String(show.image_key || '').trim();
  if (imageKey) {
    try {
      const mediaId = mediaReferenceId(imageKey);
      const redirect = await mediaResponse(db, mediaId || imageKey);
      if (redirect) return redirect;
    } catch { return fail('دریافت تصویر از فضای رسانه ناموفق بود', 503); }
  }

  const kind = new URL(request.url).searchParams.get('kind') || 'all';
  const candidates = [
    ...parseArray(show.program_images).reverse(),
    ...(kind === 'program' ? [] : parseArray(show.images).reverse()),
  ];
  for (const candidate of candidates) {
    const mediaId = mediaReferenceId(candidate);
    if (mediaId) {
      try {
        const redirect = await mediaResponse(db, mediaId);
        if (redirect) return redirect;

      } catch { /* try the next explicitly stored candidate */ }
      continue;
    }
    if (kind === 'program' && candidate.startsWith('/')) {
      const sameOrigin = new URL(candidate, request.url);
      if (sameOrigin.origin === new URL(request.url).origin) {
        try {
          const response = await fetch(sameOrigin, { signal: AbortSignal.timeout(15000), cache: 'no-store' }).catch(() => null);
          if (response?.ok) {
            const bytes = new Uint8Array(await response.arrayBuffer());
            const mime = imageMime(bytes, response.headers.get('content-type') || '');
            if (bytes.byteLength && bytes.byteLength <= 20 * 1024 * 1024 && mime) {
              return new Response(bytes, { status: 200, headers: { 'Content-Type': mime, 'Content-Length': String(bytes.byteLength), 'Cache-Control': 'private, max-age=60', 'X-Content-Type-Options': 'nosniff' } });
            }
          }
        } catch { /* try the next stored candidate */ }
      }
      continue;
    }
    if (!/^https:\/\//i.test(candidate)) continue;
    try {
      const imported = await fetchImageOnEdge(candidate);
      const bytes = new Uint8Array(imported.buffer);
      const mime = imageMime(bytes, imported.mime);
      if (!bytes.byteLength || bytes.byteLength > 20 * 1024 * 1024 || !mime) continue;
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': mime,
          'Content-Length': String(bytes.byteLength),
          'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch { /* stale or inaccessible source: try the next saved URL */ }
  }
  return fail('تصویر اصلی برای این برنامه ثبت نشده است', 404);
}
