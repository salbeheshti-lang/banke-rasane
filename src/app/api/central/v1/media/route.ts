import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import {
  getB2ProviderErrorDetails,
  CENTRAL_MEDIA_CATEGORIES,
  CENTRAL_MEDIA_MAX_BYTES,
  CENTRAL_MEDIA_MIME_EXTENSIONS,
  deleteB2Object,
  presignB2,
  verifyB2ObjectSha256,
} from '@/lib/central-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
function validSha(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

function hasOptimizedSignature(bytes: Uint8Array, mime: string): boolean {
  if (mime === 'image/webp') return bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF' && new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP';
  if (mime === 'video/mp4') return bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4, 8)) === 'ftyp';
  return false;
}
function isPreservedImageFormat(bytes: Uint8Array, mime: string): boolean {
  const text = (start: number, end: number) => new TextDecoder().decode(bytes.subarray(start, end));
  if (mime === 'image/gif') return bytes.length >= 6 && (text(0, 6) === 'GIF87a' || text(0, 6) === 'GIF89a');
  if (mime === 'image/avif') return bytes.length >= 12 && text(4, 8) === 'ftyp' && text(8, 12).includes('avif');
  if (mime === 'image/png' && bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((v, i) => bytes[i] === v)) {
    for (let i = 8; i + 12 <= bytes.length;) {
      const length = new DataView(bytes.buffer, bytes.byteOffset + i, 4).getUint32(0);
      if (text(i + 4, i + 8) === 'acTL') return true;
      if (length > bytes.length || i + 12 + length > bytes.length) return false;
      i += 12 + length;
    }
  }
  if (mime === 'image/webp' && bytes.length >= 12 && text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') {
    for (let i = 12; i + 8 <= bytes.length;) {
      const chunk = text(i, i + 4);
      const length = new DataView(bytes.buffer, bytes.byteOffset + i + 4, 4).getUint32(0, true);
      if (chunk === 'ANIM' || chunk === 'ANMF') return true;
      if (length > bytes.length || i + 8 + length > bytes.length) return false;
      i += 8 + length + (length % 2);
    }
  }
  return false;
}
function containsByteSequence(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (!needle.length || needle.length > haystack.length) return false;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

type CentralDb = NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>;
type CentralMediaUser = NonNullable<Awaited<ReturnType<typeof authenticateCentralRequest>>>;

async function uploadMultipartMedia(request: Request, db: CentralDb, user: CentralMediaUser) {
  let id = '';
  let key = '';
  let uploaded = false;
  let registered = false;
  let stage = 'read-form';
  try {
    const form = await request.formData();
    const file = form.get('file');
    const category = String(form.get('category') || '');
    if (!(file instanceof File) || file.size < 1) return fail('فایل رسانه انتخاب نشده یا خالی است', 400);
    if (!CENTRAL_MEDIA_CATEGORIES.includes(category as typeof CENTRAL_MEDIA_CATEGORIES[number])) {
      return fail('دسته‌بندی رسانه معتبر نیست', 400);
    }
    const mime = (file.type || '').split(';')[0].trim().toLowerCase();
    const extension = CENTRAL_MEDIA_MIME_EXTENSIONS[mime];
    const maxBytes = CENTRAL_MEDIA_MAX_BYTES[category as keyof typeof CENTRAL_MEDIA_MAX_BYTES];
    if (!extension || !Number.isSafeInteger(file.size) || file.size > maxBytes) {
      return fail('نوع یا حجم فایل برای این دسته‌بندی مجاز نیست', 413);
    }

    // Fail closed when optimization is enabled: only the expected optimized
    // formats may reach permanent B2 storage. The browser pipeline must never
    // fall back to the original source bytes.
    const optimizationRow = await db.prepare(
      "SELECT setting_json FROM app_settings WHERE setting_key = 'media_optimization' LIMIT 1",
    ).first<{ setting_json: string }>();
    let optimizationEnabled = false;
    try {
      optimizationEnabled = JSON.parse(optimizationRow?.setting_json || '{}')?.enabled === true;
    } catch { optimizationEnabled = false; }
    const expectedMime = category === 'images' ? 'image/webp' : ['videos', 'social-videos'].includes(category) ? 'video/mp4' : null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== file.size || bytes.byteLength < 1) return fail('خواندن فایل رسانه ناموفق بود', 400);
    const preservedImage = optimizationEnabled && category === 'images' && isPreservedImageFormat(bytes, mime);
    if (optimizationEnabled && expectedMime && mime !== expectedMime && !preservedImage) {
      return fail('قالب فایل با سیاست بهینه‌سازی فعال سازگار نیست؛ نسخه فشرده‌شده را دوباره بارگذاری کنید. فایل اصلی ذخیره نشد.', 415);
    }
    if (optimizationEnabled && expectedMime && !preservedImage && !hasOptimizedSignature(bytes, mime)) return fail('ساختار واقعی فایل با نسخهٔ بهینه‌شدهٔ مورد انتظار مطابقت ندارد؛ فایل اصلی ذخیره نشد.', 415);
    if (optimizationEnabled && category === 'social-videos' && !containsByteSequence(bytes, new TextEncoder().encode('bankresaneh-social-v1'))) return fail('کلیپ اجتماعی باید خروجی برندشدهٔ مسیر رسمی تبدیل بانک رسانه باشد؛ فایل اصلی ذخیره نشد.', 415);
    const checksum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer))]
      .map(value => value.toString(16).padStart(2, '0')).join('');
    id = crypto.randomUUID();
    key = 'media/' + category + '/' + id + '.' + extension;
    const now = Math.floor(Date.now() / 1000);

    stage = 'reserve-d1';
    const reservation = await db.prepare(
      'INSERT INTO media_upload_reservations (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(id, key, category, mime, bytes.byteLength, checksum, user.id, now, now + 900).run() as { meta?: { changes?: number } };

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
      const details = await getB2ProviderErrorDetails(upload, 'PUT');
      throw new Error('B2_PROVIDER_ERROR_PUT_' + details.status + '_' + details.code + '_' + (details.requestId || 'NO_REQUEST_ID'));
    }
    uploaded = true;

    stage = 'verify-b2-sha256';
    if (!(await verifyB2ObjectSha256(key, bytes.byteLength, checksum, mime))) {
      throw new Error('B2_CHECKSUM_MISMATCH');
    }

    stage = 'register-media-d1';
    await db.prepare(
      "INSERT INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
    ).bind(id, key, category, mime, bytes.byteLength, checksum, user.id, now).run();
    registered = true;
    await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run();
    stage = 'write-activity-log';
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'upload', 'media', id, 'بارگذاری رسانه: ' + category + ' (' + bytes.byteLength + ' bytes)', now).run();

    return NextResponse.json({
      success: true, id, mediaUrl: '/api/media/' + id,
      mimeType: mime, size: bytes.byteLength, sha256: checksum,
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    if (id) await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run().catch(() => {});
    if (registered && id) await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ?').bind(Math.floor(Date.now() / 1000), id).run().catch(() => {});
    if (uploaded && key) await deleteB2Object(key).catch(() => {});
    const message = error instanceof Error ? error.message : '';
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    const code = /^B2_UPLOAD_FAILED_\d{3}_[A-Z0-9_-]{1,100}$/i.test(message) ? message
      : message === 'B2_CHECKSUM_MISMATCH' ? message
      : message === 'Backblaze B2 is not fully configured' ? 'B2_CONFIG_INCOMPLETE'
      : /^B2_PROVIDER_ERROR_[A-Z0-9_]+_\d{3}_[A-Z0-9._-]+_[A-Z0-9._-]+$/i.test(message) ? message
      : /^B2 object verification failed \(\d{3}\)$/i.test(message) ? message
      : 'UNCLASSIFIED';
    console.error('[central-media-upload] failed', { stage, errorName, code });
    const outcome = errorName === 'AbortError' ? 'cancelled' : 'failed';
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, outcome === 'cancelled' ? 'upload_cancelled' : 'upload_failed', 'media', id || '', 'status=' + outcome + '; stage=' + stage + '; code=' + code, Math.floor(Date.now() / 1000)).run().catch(() => {});
    return NextResponse.json({ error: 'بارگذاری رسانه در فضای مرکزی ناموفق بود', code, stage }, {
      status: 503, headers: { 'Cache-Control': 'no-store, private' },
    });
  }
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);
  if (user.role === 'viewer' || (!hasCentralPermission(user, 'add_shows') && !hasCentralPermission(user, 'edit_shows'))) {
    return fail('اجازه بارگذاری رسانه ندارید', 403);
  }

  if ((request.headers.get('content-type') || '').toLowerCase().includes('multipart/form-data')) {
    return uploadMultipartMedia(request, db, user);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('درخواست نامعتبر است', 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return fail('درخواست نامعتبر است', 400);
  }

  const action = String(body.action || '');
  if (action === 'create-upload') {
    const category = String(body.category || '');
    const mime = String(body.mimeType || '').split(';')[0].trim().toLowerCase();
    const size = Number(body.size);
    const checksum = String(body.sha256 || '').toLowerCase();
    const extension = CENTRAL_MEDIA_MIME_EXTENSIONS[mime];
    if (!CENTRAL_MEDIA_CATEGORIES.includes(category as typeof CENTRAL_MEDIA_CATEGORIES[number]) ||
        !extension || !Number.isSafeInteger(size) || size < 1 ||
        size > CENTRAL_MEDIA_MAX_BYTES[category] || !validSha(checksum)) {
      return fail('نوع، حجم یا checksum فایل معتبر نیست', 400);
    }
    const createOptimization = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'media_optimization' LIMIT 1").first<{ setting_json: string }>();
    let createOptimizationEnabled = false;
    try { createOptimizationEnabled = JSON.parse(createOptimization?.setting_json || '{}')?.enabled === true; } catch { createOptimizationEnabled = false; }
    if (createOptimizationEnabled && ['images', 'videos', 'social-videos'].includes(category)) return fail('در حالت بهینه‌سازی، مسیر بارگذاری مستقیم B2 برای تصویر و ویدئو غیرفعال است؛ از مسیر امن بارگذاری مرکزی استفاده کنید.', 409);

    try {
      const now = Math.floor(Date.now() / 1000);
      const id = crypto.randomUUID();
      const key = 'media/' + category + '/' + id + '.' + extension;
      const reserveResult = await db.prepare(
        'INSERT INTO media_upload_reservations (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(id, key, category, mime, size, checksum, user.id, now, now + 900).run() as { meta?: { changes?: number } };
      try {
        const uploadUrl = await presignB2('PUT', key, mime, checksum, 600);
        return NextResponse.json({
          id, key, uploadUrl, method: 'PUT',
          headers: { 'Content-Type': mime, 'x-amz-meta-category': category, 'x-amz-meta-sha256': checksum },
          expiresIn: 600, size,
        }, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run();
        throw error;
      }
    } catch (error) {
      console.error('[central-b2] create upload URL failed', error);
      return fail('ساخت لینک بارگذاری B2 ناموفق بود', 503);
    }
  }

  if (action === 'complete-upload') {
    const id = body.id;
    const category = String(body.category || '');
    const mime = String(body.mimeType || '').split(';')[0].trim().toLowerCase();
    const size = Number(body.size);
    const checksum = String(body.sha256 || '').toLowerCase();
    if (!validId(id) || !CENTRAL_MEDIA_CATEGORIES.includes(category as typeof CENTRAL_MEDIA_CATEGORIES[number]) ||
        !CENTRAL_MEDIA_MIME_EXTENSIONS[mime] || !Number.isSafeInteger(size) || size < 1 ||
        size > CENTRAL_MEDIA_MAX_BYTES[category] || !validSha(checksum)) {
      return fail('مشخصات فایل معتبر نیست', 400);
    }
    const extension = CENTRAL_MEDIA_MIME_EXTENSIONS[mime];
    const key = 'media/' + category + '/' + id + '.' + extension;
    try {
      const existing = await db.prepare('SELECT id FROM media_objects WHERE id = ? AND deleted_at IS NULL').bind(id).first();
      if (existing) return NextResponse.json({ success: true, id, alreadyRegistered: true });
      const reservation = await db.prepare(
        'SELECT object_key, media_type, mime_type, size_bytes, checksum_sha256 FROM media_upload_reservations WHERE id = ? AND created_by = ? AND expires_at > ? LIMIT 1',
      ).bind(id, user.id, Math.floor(Date.now() / 1000)).first<{ object_key: string; media_type: string; mime_type: string; size_bytes: number; checksum_sha256: string }>();
      if (!reservation || reservation.object_key !== key || reservation.media_type !== category ||
          reservation.mime_type !== mime || Number(reservation.size_bytes) !== size || reservation.checksum_sha256 !== checksum) {
        return fail('رزرو بارگذاری پیدا نشد یا مشخصات فایل تغییر کرده است', 409);
      }
      const completeOptimization = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'media_optimization' LIMIT 1").first<{ setting_json: string }>();
      let completeOptimizationEnabled = false;
      try { completeOptimizationEnabled = JSON.parse(completeOptimization?.setting_json || '{}')?.enabled === true; } catch { completeOptimizationEnabled = false; }
      if (completeOptimizationEnabled && ['images', 'videos', 'social-videos'].includes(category)) {
        try { await deleteB2Object(reservation.object_key); }
        catch { return fail('پاکسازی فایل موقت در B2 ناموفق بود؛ رزرو برای تلاش مجدد نگه داشته شد.', 503); }
        await db.prepare('DELETE FROM media_upload_reservations WHERE id = ? AND created_by = ?').bind(id, user.id).run().catch(() => {});
        return fail('در حالت بهینه‌سازی، بارگذاری مستقیم B2 مجاز نیست؛ فایل موقت پاک شد و باید از مسیر امن بارگذاری مرکزی استفاده کنید.', 409);
      }
      // Validate MIME and stored checksum metadata in the same streamed GET
      // that verifies the actual content hash, avoiding a second Class B read.
      const checksumVerified = await verifyB2ObjectSha256(key, size, checksum, mime);
      if (!checksumVerified) {
        await deleteB2Object(key).catch(() => {});
        return fail('تطبیق SHA-256 محتوای واقعی فایل ناموفق بود؛ فایل حذف شد', 422);
      }
      const now = Math.floor(Date.now() / 1000);
      await db.prepare(
        'INSERT INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      ).bind(id, key, category, mime, size, checksum, user.id, now).run();
      await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run();
      await db.prepare(
        'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(user.id, user.username, 'upload', 'media', id, 'بارگذاری رسانه: ' + category + ' (' + size + ' bytes)', now).run();
      return NextResponse.json({ success: true, id, size, mimeType: mime, sha256: checksum });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      const outcome = errorName === 'AbortError' ? 'cancelled' : 'failed';
      console.error('[central-b2] complete upload failed', { errorName });
      await db.prepare(
        'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(user.id, user.username, outcome === 'cancelled' ? 'upload_cancelled' : 'upload_failed', 'media', id, 'status=' + outcome + '; stage=complete-upload; error=' + errorName, Math.floor(Date.now() / 1000)).run().catch(() => {});
      return fail('ثبت رسانه در پایگاه مرکزی ناموفق بود', 503);
    }
  }

  return fail('عملیات رسانه ناشناخته است', 400);
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!validId(id)) return fail('شناسه رسانه معتبر نیست', 400);
  const row = await db.prepare(
    'SELECT object_key, mime_type, size_bytes, checksum_sha256 FROM media_objects WHERE id = ? AND deleted_at IS NULL LIMIT 1',
  ).bind(id).first<{ object_key: string; mime_type: string; size_bytes: number; checksum_sha256: string }>();
  if (!row) return fail('رسانه پیدا نشد', 404);
  try {
    const url = await presignB2('GET', row.object_key, '', '', 300);
    return NextResponse.json({ id, url, mimeType: row.mime_type, size: row.size_bytes, sha256: row.checksum_sha256, expiresIn: 300 }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('[central-b2] create download URL failed', error);
    return fail('ساخت لینک دریافت رسانه ناموفق بود', 503);
  }
}

export async function DELETE(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);
  if (!hasCentralPermission(user, 'delete_shows')) return fail('اجازه حذف رسانه ندارید', 403);
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!validId(id)) return fail('شناسه رسانه معتبر نیست', 400);
  const row = await db.prepare('SELECT object_key FROM media_objects WHERE id = ? AND deleted_at IS NULL LIMIT 1')
    .bind(id).first<{ object_key: string }>();
  if (!row) return fail('رسانه پیدا نشد', 404);
  try {
    await deleteB2Object(row.object_key);
    const now = Math.floor(Date.now() / 1000);
    await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').bind(now, id).run();
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'delete', 'media', id, 'حذف رسانه از B2', now).run();
    return NextResponse.json({ success: true, id });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    console.error('[central-b2] delete media failed', { errorName });
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'delete_failed', 'media', id, 'status=failed; error=' + errorName, Math.floor(Date.now() / 1000)).run().catch(() => {});
    return fail('حذف رسانه ناموفق بود', 503);
  }
}
