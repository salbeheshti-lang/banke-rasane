import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { b2Head, deleteB2Object, presignB2, verifyB2ObjectSha256 } from '@/lib/central-b2';
import { fetchImageOnEdge } from '@/lib/edge-image-fetch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_IMPORT_BYTES = 50 * 1024 * 1024;
const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-ms-bmp': 'bmp', 'image/tiff': 'tif',
  'image/x-tiff': 'tif', 'image/heic': 'heic', 'image/heif': 'heif', 'image/jp2': 'jp2',
  'image/jpx': 'jpx', 'image/jxl': 'jxl', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico',
};

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}
function detectMime(bytes: Uint8Array, declared: string): string {
  const mime = declared.split(';')[0].trim().toLowerCase();
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v)) return 'image/png';
  if (bytes.length >= 6 && (new TextDecoder().decode(bytes.subarray(0,6)) === 'GIF87a' || new TextDecoder().decode(bytes.subarray(0,6)) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0,4)) === 'RIFF' && new TextDecoder().decode(bytes.subarray(8,12)) === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4,12)).startsWith('ftypavif')) return 'image/avif';
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4,8)) === 'ftyp') {
    const brand = new TextDecoder().decode(bytes.subarray(8,12));
    if (/^(?:heic|heix|hevc|hevx|mif1|msf1|heim|heis)$/.test(brand)) return brand.startsWith('hei') ? 'image/heic' : 'image/heif';
    if (brand === 'jxl ') return 'image/jxl';
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0x0a) return 'image/jxl';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (bytes.length >= 4 && new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false) === 0x00000100) return 'image/x-icon';
  if (mime === 'image/svg+xml') { const text = new TextDecoder().decode(bytes.subarray(0, 2048)).trimStart(); if (text.startsWith('<svg') || text.startsWith('<?xml')) return mime; }
  if (bytes.length >= 4 && new TextDecoder().decode(bytes.subarray(0,4)) === 'II*\\u0000') return 'image/tiff';
  if (bytes.length >= 4 && new TextDecoder().decode(bytes.subarray(0,4)) === 'MM\\u0000*') return 'image/tiff';
  return mime.startsWith('image/') && EXTENSIONS[mime] ? mime : '';
}

const INTERNAL_ONLY_LICENSE = 'UNKNOWN — internal archive only; not licensed for redistribution';
type ImageAttribution = { sourceUrl: string; licenseName: string; licenseUrl: string; creator: string; sourceDate: string };

function normalizeImageAttribution(value: unknown): ImageAttribution | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const sourceUrl = typeof input.sourceUrl === 'string' ? input.sourceUrl.trim().slice(0, 1000) : '';
  const licenseName = typeof input.license === 'string' ? input.license.trim().slice(0, 160) : '';
  const licenseUrl = typeof input.licenseUrl === 'string' ? input.licenseUrl.trim().slice(0, 1000) : '';
  const creator = typeof input.creator === 'string' ? input.creator.trim().slice(0, 400) : '';
  const sourceDate = typeof input.date === 'string' ? input.date.trim().slice(0, 120) : '';
  if (!sourceUrl.toLowerCase().startsWith('https://') || !licenseName) return null;
  const internalOnly = licenseName === INTERNAL_ONLY_LICENSE;
  const explicitlyReusable = /^(?:CC0|CC BY(?:-SA)?|Public domain)/i.test(licenseName);
  const restricted = /(?:NC|ND)/i.test(licenseName);
  const hasLicenseUrl = licenseUrl.toLowerCase().startsWith('https://');
  const publicDomainOrCc0 = /^(?:CC0|Public domain)/i.test(licenseName);
  if (!internalOnly && (!explicitlyReusable || restricted || (!hasLicenseUrl && !publicDomainOrCc0))) return null;
  return { sourceUrl, licenseName, licenseUrl, creator, sourceDate };
}

async function saveImageAttribution(db: any, mediaId: string, userId: number, now: number, attribution: ImageAttribution) {
  await db.prepare(
    'INSERT INTO media_attributions (media_id, source_url, license_name, license_url, creator, source_date, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(media_id, source_url) DO UPDATE SET license_name = excluded.license_name, license_url = excluded.license_url, creator = excluded.creator, source_date = excluded.source_date, created_by = excluded.created_by, created_at = excluded.created_at',
  ).bind(mediaId, attribution.sourceUrl, attribution.licenseName, attribution.licenseUrl, attribution.creator, attribution.sourceDate, userId, now).run();
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  if (user.role === 'viewer' || (!hasCentralPermission(user, 'add_shows') && !hasCentralPermission(user, 'edit_shows'))) {
    return fail('اجازه افزودن یا ویرایش تصویر را ندارید', 403);
  }

  let bytes: Uint8Array;
  let declaredMime = '';
  let attribution: ImageAttribution | null = null;
  let prepareOnly = false;
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('multipart/form-data')) {
    let form: FormData;
    try { form = await request.formData(); } catch { return fail('فرم تصویر معتبر نیست', 400); }
    const file = form.get('file');
    if (!(file instanceof File) || file.size <= 0) return fail('فایل تصویر ارسال نشده است', 400);
    if (file.size > MAX_IMPORT_BYTES) return fail('حجم تصویر بیش از ۵۰ مگابایت است', 413);
    const extensionMime: Record<string, string> = { heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp', svg: 'image/svg+xml', jxl: 'image/jxl', jp2: 'image/jp2', jpx: 'image/jpx', ico: 'image/x-icon' };
    declaredMime = file.type || extensionMime[file.name.split('.').pop()?.toLowerCase() || ''] || '';
    bytes = new Uint8Array(await file.arrayBuffer());
    const rawAttribution = form.get('attribution');
    if (typeof rawAttribution === 'string' && rawAttribution.trim()) {
      try { attribution = normalizeImageAttribution(JSON.parse(rawAttribution)); } catch { return fail('اطلاعات منبع یا مجوز تصویر معتبر نیست', 400); }
      if (!attribution) return fail('اطلاعات منبع یا مجوز تصویر معتبر نیست', 400);
      if (attribution.licenseName === INTERNAL_ONLY_LICENSE && user.role !== 'manager') return fail('ثبت تصویر با مجوز نامشخص برای آرشیو داخلی فقط با تأیید مدیر مجاز است', 403);
    }
  } else {
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('درخواست تصویر نامعتبر است', 400);
      body = parsed as Record<string, unknown>;
    } catch { return fail('درخواست تصویر نامعتبر است', 400); }
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    prepareOnly = body.prepareOnly === true;
    if (!url) return fail('لینک تصویر الزامی است', 400);
    if (body.attribution !== undefined && body.attribution !== null) {
      attribution = normalizeImageAttribution(body.attribution);
      if (!attribution) return fail('اطلاعات منبع یا مجوز تصویر معتبر و قابل بازنشر نیست', 400);
      if (attribution.licenseName === INTERNAL_ONLY_LICENSE && user.role !== 'manager') {
        return fail('ثبت تصویر با مجوز نامشخص برای آرشیو داخلی فقط با تأیید مدیر مجاز است', 403);
      }
    }
    try {
      const result = await fetchImageOnEdge(url);
      bytes = new Uint8Array(result.buffer);
      declaredMime = result.mime;
    } catch (error: any) {
      return fail(error?.message || 'دریافت تصویر از منبع ناموفق بود', Number(error?.statusCode) || 502);
    }
    if (bytes.byteLength > MAX_IMPORT_BYTES) return fail('حجم تصویر بیش از ۵۰ مگابایت است', 413);
  }

  if (!bytes.length || bytes.byteLength > MAX_IMPORT_BYTES) return fail('حجم تصویر معتبر نیست', 413);
  const mime = detectMime(bytes, declaredMime);
  const extension = EXTENSIONS[mime];
  if (!extension) return fail('قالب تصویر معتبر یا قابل‌شناسایی نیست', 415);
  if (mime === 'image/svg+xml') {
    const svg = new TextDecoder().decode(bytes);
    if (/<script\\b|<foreignObject\\b|<!DOCTYPE|<!ENTITY|(?:href|xlink:href)\\s*=\\s*[\"'](?:https?:|file:|\\/\\/)|url\\(\\s*[\"']?(?:https?:|file:|\\/\\/)/i.test(svg)) return fail('فایل SVG دارای محتوای اجرایی یا منبع خارجی است', 415);
  }
  const optimizationRow = await db.prepare(\"SELECT setting_json FROM app_settings WHERE setting_key = 'media_optimization' LIMIT 1\").first<{ setting_json: string }>();
  let optimizationEnabled = false;
  try { optimizationEnabled = JSON.parse(optimizationRow?.setting_json || '{}')?.enabled === true; } catch { optimizationEnabled = false; }
  if (prepareOnly) {
    if (!optimizationEnabled) return fail('مسیر آماده‌سازی فقط هنگام فعال بودن فشرده‌سازی در دسترس است', 409);
    const responseBytes = Uint8Array.from(bytes);
    return new Response(responseBytes.buffer as ArrayBuffer, { headers: { 'Content-Type': mime, 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff' } });
  }
  const checksum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer))]
    .map(value => value.toString(16).padStart(2, '0')).join('');

  // Reuse an existing live media object when the exact image bytes were
  // imported before. This prevents repeated imports of the same source URL
  // (or identical image hosted at another URL) from creating gallery copies.
  const existingMedia = await db.prepare(
    'SELECT id, mime_type, size_bytes FROM media_objects WHERE checksum_sha256 = ? AND deleted_at IS NULL LIMIT 1',
  ).bind(checksum).first<{ id: string; mime_type: string; size_bytes: number }>();
  if (existingMedia?.id) {
    if (attribution) {
      try {
        await saveImageAttribution(db, existingMedia.id, user.id, Math.floor(Date.now() / 1000), attribution);
      } catch {
        return fail('ثبت اطلاعات منبع و مجوز تصویر ناموفق بود', 503);
      }
    }
    return NextResponse.json({
      success: true,
      id: existingMedia.id,
      mediaUrl: '/api/media/' + existingMedia.id,
      mimeType: existingMedia.mime_type || mime,
      size: Number(existingMedia.size_bytes || bytes.byteLength),
      sha256: checksum,
      deduplicated: true,
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  }

  const id = crypto.randomUUID();
  const key = 'media/images/' + id + '.' + extension;
  const now = Math.floor(Date.now() / 1000);
  let uploaded = false;
  let registered = false;
  // Keep the failing stage observable without logging URLs, credentials or provider bodies.
  let stage = 'reserve-d1';

  try {
    const reservation = await db.prepare(
      'INSERT INTO media_upload_reservations (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(id, key, 'images', mime, bytes.byteLength, checksum, user.id, now, now + 900).run() as { meta?: { changes?: number } };

    stage = 'sign-b2-upload';
    const uploadUrl = await presignB2('PUT', key, mime, checksum, 600);
    stage = 'put-b2-object';
    const upload = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mime, 'x-amz-meta-sha256': checksum },
      body: bytes.buffer as ArrayBuffer,
      signal: AbortSignal.timeout(30000),
    });
    if (!upload.ok) {
      const responseBody = (await upload.text().catch(() => '')).slice(0, 4000);
      const providerCode = responseBody.match(/<Code>([^<]{1,100})<\/Code>/i)?.[1] || 'UNKNOWN';
      throw new Error('B2_UPLOAD_FAILED_' + upload.status + '_' + providerCode.replace(/[^A-Za-z0-9_-]/g, ''));
    }
    uploaded = true;

    stage = 'verify-b2-head';
    const head = await b2Head(key);
    stage = 'verify-b2-sha256';
    if (!head || head.size !== bytes.byteLength || head.mime !== mime || head.checksum !== checksum ||
        !(await verifyB2ObjectSha256(key, bytes.byteLength, checksum))) {
      throw new Error('B2_CHECKSUM_MISMATCH');
    }

    stage = 'register-media-d1';
    await db.prepare(
      "INSERT INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at) VALUES (?, ?, 'images', ?, ?, ?, ?, ?, NULL)",
    ).bind(id, key, mime, bytes.byteLength, checksum, user.id, now).run();
    registered = true;
    if (attribution) await saveImageAttribution(db, id, user.id, now, attribution);
    await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run();
    stage = 'write-activity-log';
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'upload', 'media', id, 'واردکردن تصویر در فضای مرکزی: ' + mime + ' (' + bytes.byteLength + ' bytes)', now).run();

    return NextResponse.json({
      success: true,
      id,
      mediaUrl: '/api/media/' + id,
      mimeType: mime,
      size: bytes.byteLength,
      sha256: checksum,
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run().catch(() => {});
    if (registered) await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ?').bind(Math.floor(Date.now() / 1000), id).run().catch(() => {});
    if (uploaded) await deleteB2Object(key).catch(() => {});
    // Log only a short machine-readable code; never log presigned URLs,
    // credentials, request headers, or provider response bodies.
    const message = error instanceof Error ? error.message : '';
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    const safeErrorCode =
      /^B2_UPLOAD_FAILED_\d{3}_[A-Z0-9_-]{1,100}$/i.test(message) ? message :
      /^B2 object verification failed \(\d{3}\)$/i.test(message) ? message :
      message === 'B2_CHECKSUM_MISMATCH' ? message :
      message === 'Backblaze B2 is not fully configured' ? 'B2_CONFIG_INCOMPLETE' :
      message === 'A valid MIME type and SHA-256 are required for upload signing' ? 'B2_UPLOAD_SIGNING_INPUT_INVALID' :
      'UNCLASSIFIED';
    console.error('[central-media-import] upload failed', { stage, errorName, code: safeErrorCode });
    const outcome = errorName === 'AbortError' ? 'cancelled' : 'failed';
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, outcome === 'cancelled' ? 'upload_cancelled' : 'upload_failed', 'media', id || '', 'status=' + outcome + '; stage=' + stage + '; code=' + safeErrorCode, Math.floor(Date.now() / 1000)).run().catch(() => {});
    return NextResponse.json({
      error: 'ثبت تصویر در فضای رسانه مرکزی ناموفق بود؛ دوباره تلاش کنید',
      code: safeErrorCode,
      stage,
    }, { status: 503, headers: { 'Cache-Control': 'no-store, private' } });
  }
}
