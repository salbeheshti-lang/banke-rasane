import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { deleteB2Object, presignB2, verifyB2ObjectSha256 } from '@/lib/central-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_LOGO_BYTES = 5 * 1024 * 1024;
function fail(error: string, status: number) {
  return NextResponse.json({ ok: false, error }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
function hex(bytes: Uint8Array) {
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
}
function validPng(bytes: Uint8Array) {
  return bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value);
}
function validJpeg(bytes: Uint8Array) {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}
function validWebp(bytes: Uint8Array) {
  return bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF' && new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP';
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  if (!hasCentralPermission(user, 'export_reports') && !hasCentralPermission(user, 'manage_settings')) {
    return fail('دسترسی به لوگوی گزارش مجاز نیست', 403);
  }
  const setting = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'report_logo_media'").first<{ setting_json: string }>();
  if (!setting?.setting_json) return fail('لوگوی سفارشی ثبت نشده است', 404);
  let saved: { mediaId?: string; contentType?: string } = {};
  try { saved = JSON.parse(setting.setting_json); } catch { return fail('اطلاعات لوگوی گزارش نامعتبر است', 500); }
  const mediaId = String(saved.mediaId || '');
  const media = await db.prepare(
    "SELECT object_key, mime_type, size_bytes FROM media_objects WHERE id = ? AND media_type = 'images' AND deleted_at IS NULL LIMIT 1",
  ).bind(mediaId).first<{ object_key: string; mime_type: string; size_bytes: number }>();
  if (!media) return fail('فایل لوگوی گزارش پیدا نشد', 404);
  try {
    const url = await presignB2('GET', media.object_key, '', '', 120);
    const object = await fetch(url, { signal: AbortSignal.timeout(10000), cache: 'no-store' });
    if (!object.ok || !object.body) return fail('دریافت لوگوی گزارش ناموفق بود', 502);
    return new Response(object.body, {
      status: 200,
      headers: {
        'Content-Type': media.mime_type,
        'Content-Length': String(media.size_bytes),
        'Cache-Control': 'private, no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch { return fail('خواندن لوگوی گزارش ناموفق بود', 503); }
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  if (user.role !== 'manager' && !hasCentralPermission(user, 'manage_settings')) {
    return fail('فقط مدیر یا کاربر دارای مجوز مدیریت تنظیمات می‌تواند لوگوی گزارش را تغییر دهد', 403);
  }
  let form: FormData;
  try { form = await request.formData(); } catch { return fail('فرم بارگذاری معتبر نیست', 400); }
  const file = form.get('file');
  if (!(file instanceof File) || file.size <= 0) return fail('فایل تصویری ارسال نشده است', 400);
  if (file.size > MAX_LOGO_BYTES) return fail('حجم فایل بیش از ۵ مگابایت است', 413);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const png = validPng(bytes);
  const jpeg = validJpeg(bytes);
  const webp = validWebp(bytes);
  if (!png && !jpeg && !webp) return fail('فقط تصویر PNG، JPEG یا WebP معتبر پذیرفته می‌شود', 415);
  const mime = png ? 'image/png' : jpeg ? 'image/jpeg' : 'image/webp';
  const extension = png ? 'png' : jpeg ? 'jpg' : 'webp';
  const optimizationRow = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'media_optimization' LIMIT 1").first<{ setting_json: string }>();
  let optimizationEnabled = false;
  try { optimizationEnabled = JSON.parse(optimizationRow?.setting_json || '{}')?.enabled === true; } catch { optimizationEnabled = false; }
  let animatedPng = false;
  if (png) {
    for (let i = 8; i + 12 <= bytes.length;) {
      const length = new DataView(bytes.buffer, bytes.byteOffset + i, 4).getUint32(0);
      if (new TextDecoder().decode(bytes.subarray(i + 4, i + 8)) === 'acTL') { animatedPng = true; break; }
      if (length > bytes.length || i + 12 + length > bytes.length) break;
      i += 12 + length;
    }
  }
  if (optimizationEnabled && mime !== 'image/webp' && !animatedPng) return fail('در حالت بهینه‌سازی فعال، فقط WebP بهینه‌شده یا APNG حفظ‌شده پذیرفته می‌شود؛ فایل اصلی ذخیره نشد.', 415);
  const checksum = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer)));
  const id = crypto.randomUUID();
  const objectKey = 'media/images/' + id + '.' + extension;
  let mediaRegistered = false;
  let settingSaved = false;
  const now = Math.floor(Date.now() / 1000);
  try {
    const reservation = await db.prepare(
      'INSERT INTO media_upload_reservations (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(id, objectKey, 'images', mime, bytes.byteLength, checksum, user.id, now, now + 900).run() as { meta?: { changes?: number } };

    const uploadUrl = await presignB2('PUT', objectKey, mime, checksum, 300);
    const upload = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mime, 'x-amz-meta-sha256': checksum },
      body: bytes.buffer as ArrayBuffer,
      signal: AbortSignal.timeout(15000),
    });
    if (!upload.ok) { await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run().catch(() => {}); return fail('بارگذاری لوگو در B2 ناموفق بود', 502); }
    if (!(await verifyB2ObjectSha256(objectKey, bytes.byteLength, checksum, mime))) {
      await deleteB2Object(objectKey).catch(() => {});
      await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run().catch(() => {});
      return fail('تطبیق محتوای لوگوی بارگذاری‌شده ناموفق بود', 422);
    }
    const oldSetting = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'report_logo_media'").first<{ setting_json: string }>();
    let oldMediaId = '';
    try { oldMediaId = String(JSON.parse(oldSetting?.setting_json || '{}').mediaId || ''); } catch {}
    await db.prepare(
      "INSERT INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at) VALUES (?, ?, 'images', ?, ?, ?, ?, ?, NULL)",
    ).bind(id, objectKey, mime, bytes.byteLength, checksum, user.id, now).run();
    mediaRegistered = true;
    await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run();
    const saved = {
      mediaId: id,
      contentType: mime,
      name: String(file.name || 'report-logo').replaceAll('/', '_').replaceAll('\\', '_').replace(/[\u0000-\u001f]/g, '_').slice(0, 120),
      updatedAt: new Date().toISOString(),
      size: bytes.byteLength,
    };
    await db.prepare(`INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at)
      VALUES ('report_logo_media', ?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_json=excluded.setting_json,
      updated_by=excluded.updated_by, updated_at=excluded.updated_at`).bind(JSON.stringify(saved), user.id, now).run();
    settingSaved = true;
    await db.prepare(
      "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'update_report_logo', 'settings', 'report_logo', ?, ?)",
    ).bind(user.id, user.username, 'Updated shared report logo: ' + mime + ' (' + bytes.byteLength + ' bytes)', now).run().catch(() => {});
    if (oldMediaId && oldMediaId !== id) {
      const old = await db.prepare('SELECT object_key FROM media_objects WHERE id = ? AND deleted_at IS NULL').bind(oldMediaId).first<{ object_key: string }>();
      await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').bind(now, oldMediaId).run().catch(() => {});
      if (old?.object_key) await deleteB2Object(old.object_key).catch(() => {});
    }
    return NextResponse.json({ ok: true, url: '/api/central/v1/settings/logo', size: bytes.byteLength }, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    console.error('[central-report-logo] upload failed', error);
    await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(id).run().catch(() => {});
    if (!settingSaved && mediaRegistered) {
      await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').bind(now, id).run().catch(() => {});
    }
    if (!settingSaved) await deleteB2Object(objectKey).catch(() => {});
    return fail('ذخیره لوگوی گزارش ناموفق بود', 503);
  }
}
