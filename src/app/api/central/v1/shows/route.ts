import { NextResponse } from 'next/server';
import {
  authenticateCentralRequest,
  centralRowToShow,
  hasCentralPermission,
  getCentralDatabase,
} from '@/lib/central-d1';
import { CENTRAL_SHOW_COLUMNS, serializeCentralShow } from '@/lib/central-shows';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, {
    status,
    headers: { 'Cache-Control': 'no-store, private' },
  });
}

function ftsQuery(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12)
    .map((term) => '"' + term.replace(/"/g, '""') + '"')
    .join(' AND ');
}

export async function GET(request: Request) {
  try {
    const db = await getCentralDatabase();
    if (!db) return jsonError('Central D1 database is not configured', 503);

    const user = await authenticateCentralRequest(request);
    if (!user) return jsonError('Unauthorized', 401);

    const url = new URL(request.url);
    const page = Math.max(1, Math.min(1_000_000, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1));
    const limit = Math.max(1, Math.min(500, Number.parseInt(url.searchParams.get('limit') || '100', 10) || 100));
    const offset = (page - 1) * limit;
    const query = ftsQuery((url.searchParams.get('q') || '').slice(0, 500));
    const category = (url.searchParams.get('category') || '').trim().slice(0, 200);
    const where: string[] = [];
    const values: unknown[] = [];
    if (query) {
      where.push('s.num IN (SELECT rowid FROM shows_fts WHERE shows_fts MATCH ?)');
      values.push(query);
    }
    if (category) {
      where.push('s.category = ?');
      values.push(category);
    }
    const filter = where.length ? ' WHERE ' + where.join(' AND ') : '';

    try {
      const result = await db.prepare(`SELECT s.* FROM shows s${filter} ORDER BY COALESCE((SELECT a.created_at FROM activity_log a WHERE a.action = 'create' AND a.target_type = 'show' AND a.target_id = CAST(s.num AS TEXT) ORDER BY a.created_at DESC, a.id DESC LIMIT 1), 0) DESC, COALESCE((SELECT a.id FROM activity_log a WHERE a.action = 'create' AND a.target_type = 'show' AND a.target_id = CAST(s.num AS TEXT) ORDER BY a.created_at DESC, a.id DESC LIMIT 1), 0) DESC, s.num DESC LIMIT ? OFFSET ?`)
        .bind(...values, limit + 1, offset)
        .all<Record<string, unknown>>();
      const fetchedShows = result.results || [];
      const hasMore = fetchedShows.length > limit;
      return NextResponse.json({
        shows: (hasMore ? fetchedShows.slice(0, limit) : fetchedShows).map(centralRowToShow),
        pagination: { page, limit, hasMore },
        backend: 'cloudflare-d1',
      }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      console.error('[central-d1] list/search shows failed', error);
      return jsonError('Central archive is temporarily unavailable', 503);
    }
  } catch (error) {
    console.error('[central-d1] list shows request failed', error);
    return NextResponse.json({ error: 'آرشیو مرکزی موقتاً در دسترس نیست؛ لطفاً کمی بعد دوباره تلاش کنید.', code: 'CENTRAL_ARCHIVE_UNAVAILABLE' }, { status: 503, headers: { 'Cache-Control': 'no-store, private' } });
  }

}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(user, 'add_shows')) return jsonError('دسترسی ایجاد برنامه ندارید', 403);

  let body: unknown;
  try { body = await request.json(); } catch { return jsonError('اطلاعات برنامه نامعتبر است', 400); }
  const show = serializeCentralShow(body);
  if (!show) return jsonError('شماره و نام برنامه الزامی و باید معتبر باشند', 400);

  try {
    const columns = [...CENTRAL_SHOW_COLUMNS];
    const placeholders = columns.map(() => '?').join(', ');
    await db.prepare(
      'INSERT INTO shows (' + columns.join(', ') + ') VALUES (' + placeholders + ')',
    ).bind(...show.values).run();
    await db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').bind(show.num).run();

    const now = Math.floor(Date.now() / 1000);
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'create', 'show', String(show.num), 'ایجاد برنامه: ' + String(show.object.name), now).run();

    return NextResponse.json({ success: true, show: centralRowToShow(show.object) }, {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    const message = String(error);
    if (/UNIQUE|PRIMARY KEY|constraint/i.test(message)) return jsonError('شماره برنامه تکراری است', 409);
    console.error('[central-d1] create show failed', error);
    return jsonError('ذخیره برنامه در آرشیو مرکزی ناموفق بود', 503);
  }
}
