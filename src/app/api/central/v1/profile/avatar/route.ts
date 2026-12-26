import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import {
  b2Head,
  classifyB2ProviderError,
  getB2ProviderDiagnostic,
  throwB2ResponseError,
  deleteB2Object,
  presignB2,
  verifyB2ObjectSha256,
} from '@/lib/central-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_AVATAR_BYTES = 1_200_000;
const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

function validImageSignature(bytes: Uint8Array, mime: string): boolean {
  if (mime === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === 'image/png') return bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((value, index) => bytes[index] === value);
  if (mime === 'image/webp') return bytes.length >= 12 &&
    new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF' &&
    new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP';
  return false;
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);

  let form: FormData;
  try { form = await request.formData(); }
  catch { return fail('فرم تصویر پروفایل معتبر نیست', 400); }
  const file = form.get('file');
  if (!(file instanceof File) || file.size < 1) return fail('تصویر پروفایل انتخاب نشده است', 400);
  const mime = String(file.type || '').split(';')[0].trim().toLowerCase();
  const extension = EXTENSIONS[mime];
  if (!extension || !Number.isSafeInteger(file.size) || file.size > MAX_AVATAR_BYTES) {
    return fail('تصویر باید JPG، PNG یا WebP و حداکثر ۱٫۲ مگابایت باشد', 413);
  }
  const optimizationRow = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'media_optimization' LIMIT 1").first<{ setting_json: string }>();
  let optimizationEnabled = false;
  try { optimizationEnabled = JSON.parse(optimizationRow?.setting_json || '{}')?.enabled === true; } catch { optimizationEnabled = false; }
  if (optimizationEnabled && mime !== 'image/webp') return fail('در حالت بهینه‌سازی فعال، فقط تصویر WebP بهینه‌شده پذیرفته می‌شود؛ فایل اصلی ذخیره نشد.', 415);

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength !== file.size || !validImageSignature(bytes, mime)) {
    return fail('محتوای فایل با فرمت اعلام‌شدهٔ تصویر مطابقت ندارد', 415);
  }
  const checksum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer))]
    .map(value => value.toString(16).padStart(2, '0')).join('');
  const id = crypto.randomUUID();
  const key = 'media/images/' + id + '.' + extension;
  const now = Math.floor(Date.now() / 1000);
  let uploaded = false;
  let registered = false;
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
    if (!upload.ok) await throwB2ResponseError(upload, 'upload');
    uploaded = true;

    stage = 'verify-b2-object';
    const head = await b2Head(key);
    if (!head || head.size !== bytes.byteLength || head.mime !== mime || head.checksum !== checksum ||
        !(await verifyB2ObjectSha256(key, bytes.byteLength, checksum))) {
      throw new Error('B2_CHECKSUM_MISMATCH');
    }

    stage = 'register-media';
    await db.prepare(
      "INSERT INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at) VALUES (?, ?, 'images', ?, ?, ?, ?, ?, NULL)",
    ).bind(id, key, mime, bytes.byteLength, checksum, user.id, now).run();
    registered = true;
    await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run();

    stage = 'activity-log';
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'profile_avatar_upload', 'media', id, 'بارگذاری تصویر پروفایل (' + bytes.byteLength + ' bytes)', now).run();

    return NextResponse.json({
      success: true, id, avatar: '/api/media/' + id, mediaUrl: '/api/media/' + id,
      size: bytes.byteLength, mimeType: mime, sha256: checksum,
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run().catch(() => {});
    if (registered) await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ?').bind(Math.floor(Date.now() / 1000), id).run().catch(() => {});
    if (uploaded) await deleteB2Object(key).catch((cleanupError) => {
      console.error('[profile-avatar-upload] B2 cleanup failed', {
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
    console.error('[profile-avatar-upload] failed', { stage, errorName, code, ...diagnostic });
    const errorMessage = code === 'B2_ACCESS_DENIED'
      ? 'کلید Backblaze برای این عملیات مجوز کافی ندارد؛ دسترسی readFiles و writeFiles برای همین Bucket را بررسی کنید.'
      : 'ذخیره تصویر پروفایل در فضای مرکزی ناموفق بود';
    return NextResponse.json({ error: errorMessage, code, stage, diagnostic }, {
      status: 503, headers: { 'Cache-Control': 'no-store, private' },
    });
  }
}
