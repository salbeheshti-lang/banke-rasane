import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { b2Head, verifyB2ObjectSha256 } from '@/lib/central-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type MediaAuditRow = {
  id: string;
  object_key: string;
  media_type: string;
  mime_type: string;
  size_bytes: number;
  checksum_sha256: string;
  show_num: number | null;
  created_at: number;
};

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  if (user.role !== 'manager') return NextResponse.json({ error: 'فقط مدیر اصلی می‌تواند سلامت رسانه‌های B2 را بررسی کند' }, { status: 403 });

  const url = new URL(request.url);
  const verify = url.searchParams.get('verify') === '1';
  const requestedLimit = Number.parseInt(url.searchParams.get('limit') || (verify ? '3' : '10'), 10);
  const limit = Math.max(1, Math.min(verify ? 1 : 10, Number.isFinite(requestedLimit) ? requestedLimit : (verify ? 1 : 10)));
  const requestedOffset = Number.parseInt(url.searchParams.get('offset') || '0', 10);
  const offset = Number.isSafeInteger(requestedOffset) ? Math.max(0, requestedOffset) : 0;
  const requestedId = (url.searchParams.get('id') || '').trim();

  // Read one extra indexed row to determine whether another page exists.
  // Avoid COUNT(*) over the full active-media table on every audit page.
  const result = requestedId
    ? await db.prepare('SELECT id, object_key, media_type, mime_type, size_bytes, checksum_sha256, show_num, created_at FROM media_objects WHERE deleted_at IS NULL AND id = ? LIMIT 1')
        .bind(requestedId).all<MediaAuditRow>()
    : await db.prepare('SELECT id, object_key, media_type, mime_type, size_bytes, checksum_sha256, show_num, created_at FROM media_objects WHERE deleted_at IS NULL ORDER BY created_at, id LIMIT ? OFFSET ?')
        .bind(limit + 1, offset).all<MediaAuditRow>();
  const fetchedRows = result.results || [];
  const hasMore = !requestedId && fetchedRows.length > limit;
  const rows = requestedId ? fetchedRows.slice(0, 1) : fetchedRows.slice(0, limit);
  const checks = await Promise.all(rows.map(async (row) => {
    try {
      const head = await b2Head(row.object_key);
      if (!head) return {
        id: row.id, mediaType: row.media_type, showNum: row.show_num,
        expectedBytes: Number(row.size_bytes), exists: false,
        metadataMatches: false, sha256Verified: false, status: 'missing',
      };
      const metadataMatches = head.size === Number(row.size_bytes) &&
        head.mime === row.mime_type && head.checksum === row.checksum_sha256;
      let sha256Verified: boolean | null = null;
      let status: string;
      // The verifier streams the response into SHA-256; it does not buffer the
      // whole object. Permit an explicitly selected object up to the 50 MiB
      // image limit so large images can be checked without browser-side CORS.
      const maxSha256VerifyBytes = requestedId ? 50 * 1024 * 1024 : 10 * 1024 * 1024;
      const canVerifySha256 = Number(row.size_bytes) <= maxSha256VerifyBytes;
      if (verify && canVerifySha256) {
        sha256Verified = /^[a-f0-9]{64}$/i.test(row.checksum_sha256 || '') &&
          await verifyB2ObjectSha256(row.object_key, Number(row.size_bytes), row.checksum_sha256);
        status = sha256Verified ? 'verified' : 'checksum_mismatch';
      } else if (verify) {
        status = 'too_large_for_streamed_sha256';
      } else {
        status = metadataMatches ? 'metadata_match' : 'metadata_mismatch';
      }
      return {
        id: row.id, mediaType: row.media_type, showNum: row.show_num,
        expectedBytes: Number(row.size_bytes), actualBytes: head.size,
        expectedMime: row.mime_type, actualMime: head.mime,
        exists: true, metadataMatches, sha256Verified, status,
      };
    } catch {
      return {
        id: row.id, mediaType: row.media_type, showNum: row.show_num,
        expectedBytes: Number(row.size_bytes), exists: null,
        metadataMatches: false, sha256Verified: null, status: 'check_error',
      };
    }
  }));
  return NextResponse.json({
    total: null,
    totalKnown: false,
    hasMore,
    offset: requestedId ? null : offset,
    requestedId: requestedId || null,
    limit: requestedId ? 1 : limit,
    verifyActualSha256: verify,
    checked: checks.length,
    nextOffset: hasMore ? offset + checks.length : null,
    checks,
  }, { headers: { 'Cache-Control': 'no-store, private' } });
}
