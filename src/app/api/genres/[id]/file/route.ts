import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { b2Head, CENTRAL_MEDIA_LIMIT_BYTES, deleteB2Object, presignB2, verifyB2ObjectSha256 } from '@/lib/central-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
};
function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}
function cleanFileName(value: string): string {
  return Array.from(value || 'attachment', (char) => {
    const code = char.charCodeAt(0);
    return char === '/' || char === String.fromCharCode(92) || char === '"' || code < 32 ? '_' : char;
  }).join('').slice(0, 180);
}
function toHex(value: ArrayBuffer): string {
  return [...new Uint8Array(value)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
async function sha256(bytes: Uint8Array): Promise<string> {
  const copy = Uint8Array.from(bytes).buffer as ArrayBuffer;
  return toHex(await crypto.subtle.digest('SHA-256', copy));
}

export async function GET(request: Request, context: Context) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  const { id } = await context.params;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return jsonError('شناسه ژانر معتبر نیست', 400);
  const file = await db.prepare(
    'SELECT file_name, mime_type, data, media_id, size, updated_at FROM genre_files WHERE genre_id = ? LIMIT 1',
  ).bind(id).first<{ file_name: string; mime_type: string; data: ArrayBuffer | Uint8Array | null; media_id: string; size: number; updated_at: number }>();
  if (!file) return jsonError('فایلی برای این ژانر ثبت نشده است', 404);
  const url = new URL(request.url);
  if (url.searchParams.get('download') !== '1') {
    return NextResponse.json({ name: file.file_name, type: file.mime_type, size: file.size, updatedAt: file.updated_at }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  try {
    let body: BodyInit | null = null;
    if (file.media_id) {
      const media = await db.prepare('SELECT object_key FROM media_objects WHERE id = ? AND deleted_at IS NULL LIMIT 1')
        .bind(file.media_id).first<{ object_key: string }>();
      if (!media) return jsonError('فایل پیوست در فضای ذخیره‌سازی پیدا نشد', 503);
      const downloadUrl = await presignB2('GET', media.object_key, '', '', 300);
      const upstream = await fetch(downloadUrl);
      if (!upstream.ok || !upstream.body) return jsonError('دریافت فایل از B2 ناموفق بود', 503);
      body = upstream.body;
    } else if (file.data) {
      body = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
    } else {
      return jsonError('محتوای فایل پیدا نشد', 503);
    }
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': file.mime_type,
        'Content-Length': String(file.size),
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file_name),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    console.error('[central-genre-file] download failed', error);
    return jsonError('دریافت فایل پیوست ناموفق بود', 503);
  }
}

export async function POST(request: Request, context: Context) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(user, 'manage_genres')) return jsonError('اجازه بارگذاری فایل ژانر ندارید', 403);
  const { id } = await context.params;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return jsonError('شناسه ژانر معتبر نیست', 400);
  const genre = await db.prepare('SELECT id FROM custom_genres WHERE id = ? AND is_active = 1 LIMIT 1').bind(id).first();
  if (!genre) return jsonError('ژانر فعال پیدا نشد', 404);

  let form: FormData;
  try { form = await request.formData(); } catch { return jsonError('فرم بارگذاری نامعتبر است', 400); }
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
    return jsonError('فایلی برای بارگذاری انتخاب نشده است', 400);
  }
  if (file.size < 1 || file.size > MAX_FILE_BYTES) return jsonError('حجم فایل باید حداکثر ۵ مگابایت باشد', 413);
  const fileName = cleanFileName(String(file.name || 'attachment'));
  const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
  const mime = TYPES[extension];
  if (!mime) return jsonError('فقط فایل‌های PDF، Excel و CSV مجاز هستند', 415);

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const checksum = await sha256(bytes);
    const used = await db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM media_objects WHERE deleted_at IS NULL')
      .first<{ total: number }>();
    if (Number(used?.total || 0) + bytes.byteLength > CENTRAL_MEDIA_LIMIT_BYTES) {
      return jsonError('سهمیهٔ ۱۰۰ گیگابایتی رسانه تکمیل شده است', 413);
    }
    const previous = await db.prepare('SELECT media_id FROM genre_files WHERE genre_id = ?').bind(id).first<{ media_id: string }>();
    const mediaId = crypto.randomUUID();
    const category = mime === 'application/pdf' ? 'pdf' : 'documents';
    const objectKey = 'media/' + category + '/' + mediaId + '.' + (extension.slice(1) || 'bin');
    const uploadUrl = await presignB2('PUT', objectKey, mime, checksum, 600);
    const uploaded = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mime, 'x-amz-meta-category': category, 'x-amz-meta-sha256': checksum },
      body: bytes,
    });
    if (!uploaded.ok) return jsonError('بارگذاری فایل در B2 ناموفق بود', 502);
    const head = await b2Head(objectKey);
    const verified = head && head.size === bytes.byteLength && head.mime === mime && head.checksum === checksum &&
      await verifyB2ObjectSha256(objectKey, bytes.byteLength, checksum);
    if (!verified) {
      await deleteB2Object(objectKey).catch(() => {});
      return jsonError('تطبیق محتوای فایل ذخیره‌شده ناموفق بود', 422);
    }

    const now = Math.floor(Date.now() / 1000);
    const mediaInsert = await db.prepare(
      'INSERT INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL WHERE (SELECT COALESCE(SUM(size_bytes), 0) FROM media_objects WHERE deleted_at IS NULL) + ? <= ?',
    ).bind(mediaId, objectKey, category, mime, bytes.byteLength, checksum, user.id, now, bytes.byteLength, CENTRAL_MEDIA_LIMIT_BYTES).run() as { meta?: { changes?: number } };
    if (!Number(mediaInsert.meta?.changes || 0)) {
      await deleteB2Object(objectKey).catch(() => {});
      return jsonError('سهمیهٔ ۱۰۰ گیگابایتی رسانه تکمیل شده است', 413);
    }
    await db.prepare(
      'INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at, media_id) VALUES (?, ?, ?, NULL, ?, ?, ?, ?) ON CONFLICT(genre_id) DO UPDATE SET file_name = excluded.file_name, mime_type = excluded.mime_type, data = NULL, size = excluded.size, updated_by = excluded.updated_by, updated_at = excluded.updated_at, media_id = excluded.media_id',
    ).bind(id, fileName, mime, bytes.byteLength, user.id, now, mediaId).run();
    if (previous?.media_id && previous.media_id !== mediaId) {
      const old = await db.prepare('SELECT object_key FROM media_objects WHERE id = ? AND deleted_at IS NULL').bind(previous.media_id).first<{ object_key: string }>();
      if (old) {
        await deleteB2Object(old.object_key).catch(() => {});
        await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ?').bind(now, previous.media_id).run();
      }
    }
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'upload_genre_file', 'genre', id, 'Uploaded ' + fileName + '; media_id=' + mediaId, now).run();
    return NextResponse.json({ success: true, name: fileName, type: mime, size: bytes.byteLength, mediaId }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[central-genre-file] upload failed', error);
    return jsonError('ذخیره فایل پیوست ناموفق بود', 503);
  }
}

export async function DELETE(request: Request, context: Context) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(user, 'manage_genres')) return jsonError('اجازه حذف فایل ژانر ندارید', 403);
  const { id } = await context.params;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return jsonError('شناسه ژانر معتبر نیست', 400);
  const previous = await db.prepare('SELECT media_id FROM genre_files WHERE genre_id = ?').bind(id).first<{ media_id: string }>();
  const deleted = await db.prepare('DELETE FROM genre_files WHERE genre_id = ?').bind(id).run() as { meta?: { changes?: number } };
  if (!Number(deleted.meta?.changes || 0)) return jsonError('فایلی برای این ژانر ثبت نشده است', 404);
  if (previous?.media_id) {
    const old = await db.prepare('SELECT object_key FROM media_objects WHERE id = ? AND deleted_at IS NULL').bind(previous.media_id).first<{ object_key: string }>();
    if (old) {
      await deleteB2Object(old.object_key).catch(() => {});
      const now = Math.floor(Date.now() / 1000);
      await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ?').bind(now, previous.media_id).run();
    }
  }
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(user.id, user.username, 'delete_genre_file', 'genre', id, 'Deleted genre attachment', now).run();
  return NextResponse.json({ success: true });
}
