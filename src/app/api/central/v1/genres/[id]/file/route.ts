import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import {
  b2Head,
  CENTRAL_MEDIA_LIMIT_BYTES,
  deleteB2Object,
  presignB2,
  verifyB2ObjectSha256,
} from '@/lib/central-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };
type GenreFileRow = {
  file_name: string;
  mime_type: string;
  data: ArrayBuffer | Uint8Array | null;
  media_id: string;
  size: number;
  updated_at: number;
};
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const FILE_TYPES: Record<string, { mime: string; extension: string; category: 'pdf' | 'documents' }> = {
  pdf: { mime: 'application/pdf', extension: 'pdf', category: 'pdf' },
  xls: { mime: 'application/vnd.ms-excel', extension: 'xls', category: 'documents' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extension: 'xlsx', category: 'documents' },
  csv: { mime: 'text/csv', extension: 'csv', category: 'documents' },
};
const fail = (error: string, status: number) =>
  NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
const nowSec = () => Math.floor(Date.now() / 1000);
const toHex = (bytes: Uint8Array) => [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');

function validGenreId(value: string): boolean {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(value);
}
function toBytes(value: ArrayBuffer | Uint8Array | null): Uint8Array {
  if (!value) return new Uint8Array();
  if (value instanceof Uint8Array) return value;
  return new Uint8Array(value);
}
function attachmentHeaders(fileName: string, mime: string, size: number): Headers {
  const headers = new Headers({
    'Content-Type': mime,
    'Content-Length': String(size),
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fileName),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  return headers;
}

export async function GET(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('برای دریافت فایل وارد شوید', 401);
  const { id } = await context.params;
  if (!validGenreId(id)) return fail('شناسه ژانر معتبر نیست', 400);

  const file = await db.prepare(
    'SELECT file_name, mime_type, data, media_id, size, updated_at FROM genre_files WHERE genre_id = ? LIMIT 1',
  ).bind(id).first<GenreFileRow>();
  if (!file) return fail('فایلی برای این ژانر ثبت نشده است', 404);

  if (new URL(request.url).searchParams.get('download') !== '1') {
    return NextResponse.json({
      name: file.file_name,
      type: file.mime_type,
      size: Number(file.size),
      updatedAt: Number(file.updated_at),
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  }

  if (file.media_id) {
    const media = await db.prepare(
      'SELECT object_key, media_type, mime_type, size_bytes FROM media_objects WHERE id = ? AND deleted_at IS NULL LIMIT 1',
    ).bind(file.media_id).first<{ object_key: string; media_type: string; mime_type: string; size_bytes: number }>();
    if (!media || !['documents', 'pdf'].includes(media.media_type)) {
      return fail('فایل پیوست در فضای B2 پیدا نشد', 503);
    }
    try {
      const signedUrl = await presignB2('GET', media.object_key, '', '', 300);
      const stored = await fetch(signedUrl, { signal: AbortSignal.timeout(30000) });
      if (!stored.ok || !stored.body) return fail('دریافت فایل از فضای B2 ناموفق بود', 503);
      const headers = attachmentHeaders(file.file_name, file.mime_type, Number(file.size));
      return new Response(stored.body, { status: 200, headers });
    } catch (error) {
      console.error('[central-genre-file] B2 download failed', error);
      return fail('دریافت فایل از فضای B2 ناموفق بود', 503);
    }
  }

  const bytes = toBytes(file.data);
  if (!bytes.byteLength) return fail('محتوای فایل پیوست موجود نیست', 503);
  return new Response(bytes.buffer as ArrayBuffer, {
    status: 200,
    headers: attachmentHeaders(file.file_name, file.mime_type, bytes.byteLength),
  });
}

export async function POST(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);
  if (!hasCentralPermission(user, 'manage_genres')) return fail('فقط مدیر یا ادمین مجاز می‌تواند فایل ژانر را بارگذاری کند', 403);
  const { id } = await context.params;
  if (!validGenreId(id)) return fail('شناسه ژانر معتبر نیست', 400);
  const genre = await db.prepare(
    'SELECT id FROM custom_genres WHERE id = ? AND is_active = 1 LIMIT 1',
  ).bind(id).first<{ id: string }>();
  if (!genre) return fail('ژانر فعال پیدا نشد', 404);

  let form: FormData;
  try { form = await request.formData(); }
  catch { return fail('فرم بارگذاری فایل معتبر نیست', 400); }
  const file = form.get('file');
  if (!(file instanceof File) || file.size < 1) return fail('فایلی برای بارگذاری انتخاب نشده است', 400);
  if (file.size > MAX_FILE_BYTES) return fail('حداکثر حجم فایل پیوست ۵ مگابایت است', 413);

  const rawName = String(file.name || 'attachment').split(/[\\/]/).pop() || 'attachment';
  const extension = rawName.split('.').pop()?.toLowerCase() || '';
  const type = FILE_TYPES[extension];
  if (!type) return fail('فقط فایل‌های PDF، Excel و CSV مجاز هستند', 415);
  const fileName = rawName.replace(/[\\r\\n\\0]/g, '_').slice(0, 200);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength !== file.size || bytes.byteLength < 1) return fail('خواندن فایل پیوست ناموفق بود', 400);
  const checksum = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer)));
  const now = nowSec();
  const idMedia = crypto.randomUUID();
  const objectKey = 'media/' + type.category + '/' + idMedia + '.' + type.extension;
  const previous = await db.prepare('SELECT media_id FROM genre_files WHERE genre_id = ? LIMIT 1')
    .bind(id).first<{ media_id: string }>();

  let uploaded = false;
  let registered = false;
  try {
    const reservation = await db.prepare(
      'INSERT INTO media_upload_reservations (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, expires_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COALESCE(SUM(size_bytes), 0) FROM media_objects WHERE deleted_at IS NULL) + (SELECT COALESCE(SUM(size_bytes), 0) FROM media_upload_reservations WHERE expires_at > ?) + ? <= ?',
    ).bind(idMedia, objectKey, type.category, type.mime, bytes.byteLength, checksum, user.id, now, now + 900, now, bytes.byteLength, CENTRAL_MEDIA_LIMIT_BYTES).run() as { meta?: { changes?: number } };
    if (!Number(reservation.meta?.changes || 0)) return fail('سهمیهٔ ۱۰۰ گیگابایتی رسانه تکمیل شده است', 413);

    // UUID object keys are unique by design; check before PUT as an additional
    // create-only safeguard. This is not a distributed lock, so migrations and
    // any deterministic-key writes must still be serialized.
    const existingObject = await b2Head(objectKey);
    if (existingObject) {
      await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(idMedia).run().catch(() => {});
      return fail('شناسهٔ فایل در فضای B2 از قبل وجود دارد', 409);
    }

    const uploadUrl = await presignB2('PUT', objectKey, type.mime, checksum, 600);
    const uploadedResponse = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': type.mime, 'x-amz-meta-sha256': checksum },
      body: bytes.buffer as ArrayBuffer,
      signal: AbortSignal.timeout(30000),
    });
    if (!uploadedResponse.ok) throw new Error('B2_UPLOAD_FAILED_' + uploadedResponse.status);
    uploaded = true;

    const head = await b2Head(objectKey);
    if (!head || head.size !== bytes.byteLength || head.mime !== type.mime || head.checksum !== checksum ||
        !(await verifyB2ObjectSha256(objectKey, bytes.byteLength, checksum))) {
      throw new Error('B2_CHECKSUM_MISMATCH');
    }

    await db.prepare(
      'INSERT INTO media_objects (id, object_key, media_type, mime_type, size_bytes, checksum_sha256, created_by, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)',
    ).bind(idMedia, objectKey, type.category, type.mime, bytes.byteLength, checksum, user.id, now).run();
    registered = true;

    await db.prepare(
      'INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at, media_id) VALUES (?, ?, ?, NULL, ?, ?, ?, ?) ON CONFLICT(genre_id) DO UPDATE SET file_name = excluded.file_name, mime_type = excluded.mime_type, data = NULL, size = excluded.size, updated_by = excluded.updated_by, updated_at = excluded.updated_at, media_id = excluded.media_id',
    ).bind(id, fileName, type.mime, bytes.byteLength, user.id, now, idMedia).run();
    await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(idMedia).run().catch(() => {});

    if (previous?.media_id && previous.media_id !== idMedia) {
      const old = await db.prepare('SELECT object_key FROM media_objects WHERE id = ? AND deleted_at IS NULL LIMIT 1')
        .bind(previous.media_id).first<{ object_key: string }>();
      if (old) {
        try {
          await deleteB2Object(old.object_key);
          await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ?').bind(now, previous.media_id).run();
        } catch { /* Preserve the previous object if provider deletion fails. */ }
      }
    }

    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'upload_genre_file', 'genre', id, 'Uploaded ' + fileName + '; media_id=' + idMedia, now).run().catch(() => {});
    return NextResponse.json({ success: true, name: fileName, type: type.mime, size: bytes.byteLength, mediaId: idMedia });
  } catch (error) {
    await db.prepare('DELETE FROM media_upload_reservations WHERE id = ?').bind(idMedia).run().catch(() => {});
    if (registered) await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ?').bind(nowSec(), idMedia).run().catch(() => {});
    if (uploaded) await deleteB2Object(objectKey).catch(() => {});
    console.error('[central-genre-file] upload failed', error instanceof Error ? error.message : 'unknown');
    return fail('بارگذاری فایل پیوست در B2 ناموفق بود', 503);
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);
  if (!hasCentralPermission(user, 'manage_genres')) return fail('فقط مدیر یا ادمین مجاز می‌تواند فایل ژانر را حذف کند', 403);
  const { id } = await context.params;
  if (!validGenreId(id)) return fail('شناسه ژانر معتبر نیست', 400);
  const previous = await db.prepare('SELECT media_id FROM genre_files WHERE genre_id = ? LIMIT 1')
    .bind(id).first<{ media_id: string }>();
  if (!previous) return fail('فایلی برای این ژانر ثبت نشده است', 404);

  if (previous.media_id) {
    const media = await db.prepare('SELECT object_key FROM media_objects WHERE id = ? AND deleted_at IS NULL LIMIT 1')
      .bind(previous.media_id).first<{ object_key: string }>();
    if (media) {
      try { await deleteB2Object(media.object_key); }
      catch { return fail('حذف فایل از فضای B2 ناموفق بود؛ اطلاعات پیوست حفظ شد', 503); }
      await db.prepare('UPDATE media_objects SET deleted_at = ? WHERE id = ?').bind(nowSec(), previous.media_id).run();
    }
  }
  await db.prepare('DELETE FROM genre_files WHERE genre_id = ?').bind(id).run();
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(user.id, user.username, 'delete_genre_file', 'genre', id, 'Deleted genre attachment', nowSec()).run().catch(() => {});
  return NextResponse.json({ success: true });
}
