import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import {
  b2Head,
  classifyB2ProviderError,
  getB2ProviderDiagnostic,
  throwB2ResponseError,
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

    // Fail closed: source bytes must never reach permanent B2 storage when enabled.
    const optimizationRow = await db.prepare(
      "SELECT setting_json FROM app_settings WHERE setting_key = 'media_optimization' LIMIT 1",
    ).first<{ setting_json: string }>();
    let optimizationEnabled = false;
    try { optimizationEnabled = JSON.parse(optimizationRow?.setting_json || '{}')?.enabled === true; }
    catch { optimizationEnabled = false; }
    const expectedOptimizedMime = category === 'images' ? 'image/webp' : ['videos', 'social-videos'].includes(category) ? 'video/mp4' : null;
    if (optimizationEnabled && expectedOptimizedMime && mime !== expectedOptimizedMime) {
      return fail('قالب فایل با سیاست بهینه‌سازی فعال سازگار نیست؛ نسخه فشرده‌شده را دوباره بارگذاری کنید. فایل اصلی ذخیره نشد.', 415);
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== file.size || bytes.byteLength < 1) return fail('خواندن فایل رسانه ناموفق بود', 400);
    if (optimizationEnabled && expectedOptimizedMime && !hasOptimizedSignature(bytes, mime)) return fail('ساختار واقعی فایل با نسخهٔ بهینه‌شدهٔ مورد انتظار مطابقت ندارد؛ فایل اصلی ذخیره نشد.', 415);
    if (optimizationEnabled && category === 'social-videos' && !new TextDecoder().decode(bytes).includes('bankresaneh-social-v1')) {
      return fail('کلیپ اجتماعی باید خروجی برندشدهٔ مسیر رسمی تبدیل بانک رسانه باشد؛ فایل اصلی ذخیره نشد.', 415);
    }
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
    if (!upload.ok) await throwB2ResponseError(upload, 'upload');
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
    if (uploaded && key) await deleteB2Object(key).catch((cleanupError) => {
      console.error('[central-media-upload] B2 cleanup failed', {
        errorName: cleanupError instanceof Error ? cleanupError.name : 'UnknownError',
        ...getB2ProviderDiagnostic(cleanupError),
      });
    });
    const message = error instanceof Error ? error.message : '';
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    const providerCode = classifyB2ProviderError(error);
    const code = providerCode || (message === 'B2_CHECKSUM_MISMATCH' ? message :
      message === 'Backblaze B2 is not fully configured' ? 'B2_CONFIG_INCOMPLETE' :
      errorName === 'TypeError' ? 'B2_NETWORK_ERROR' : 'UNCLASSIFIED');
    const diagnostic = getB2ProviderDiagnostic(error);
    console.error('[central-media-upload] failed', { stage, errorName, code, ...diagnostic });
    const outcome = errorName === 'AbortError' ? 'cancelled' : 'failed';
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, outcome === 'cancelled' ? 'upload_cancelled' : 'upload_failed', 'media', id || '', 'status=' + outcome + '; stage=' + stage + '; code=' + code, Math.floor(Date.now() / 1000)).run().catch(() => {});
    return NextResponse.json({ error: code === 'B2_ACCESS_DENIED' ? 'کلید Backblaze برای این عملیات مجوز کافی ندارد؛ دسترسی readFiles و writeFiles برای همین Bucket را بررسی کنید.' : 'بارگذاری رسانه در فضای مرکزی ناموفق بود', code, stage, diagnostic }, {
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
    const completeOptimization = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'media_optimization' LIMIT 1").first<{ setting_json: string }>();
    let completeOptimizationEnabled = false;
    try { completeOptimizationEnabled = JSON.parse(completeOptimization?.setting_json || '{}')?.enabled === true; } catch { completeOptimizationEnabled = false; }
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
      if (completeOptimizationEnabled && ['images', 'videos', 'social-videos'].includes(category)) {
        // Only delete after proving this reservation belongs to the authenticated uploader.
        try {
          await deleteB2Object(reservation.object_key);
        } catch {
          return fail('پاکسازی فایل موقت در B2 ناموفق بود؛ رزرو برای تلاش مجدد نگه داشته شد.', 503);
        }
        await db.prepare('DELETE FROM media_upload_reservations WHERE id = ? AND created_by = ?').bind(id, user.id).run().catch(() => {});
        return fail('در حالت بهینه‌سازی، بارگذاری مستقیم B2 مجاز نیست؛ فایل موقت پاک شد و باید از مسیر امن بارگذاری مرکزی استفاده کنید.', 409);
      }
      const object = await b2Head(key);
      if (!object || object.size !== size || object.mime !== mime || object.checksum !== checksum) {
        return fail('فایل بارگذاری‌شده در B2 با مشخصات اعلام‌شده تطبیق ندارد', 409);
      }
      // B2's S3-compatible API does not validate a custom x-amz-meta checksum.
      // Stream the object through the Worker and hash incrementally so large files
      // are never buffered entirely in Worker memory.
      const checksumVerified = await verifyB2ObjectSha256(key, size, checksum);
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
