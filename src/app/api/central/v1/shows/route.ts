import { NextResponse } from 'next/server';
import {
  authenticateCentralRequest,
  centralRowToShow,
  getCentralDatabase,
} from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * Read-only first slice of the central D1 API.
 * This route intentionally uses a separate /api/central/v1 namespace while
 * the legacy SQLite API remains authoritative for the rest of the app.
 */
export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);

  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);

  const url = new URL(request.url);
  const page = Math.max(1, Math.min(1_000_000, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1));
  const limit = Math.max(1, Math.min(500, Number.parseInt(url.searchParams.get('limit') || '100', 10) || 100));
  const offset = (page - 1) * limit;

  try {
    const [countRow, result] = await Promise.all([
      db.prepare('SELECT COUNT(*) AS total FROM shows').first<{ total: number }>(),
      db.prepare('SELECT * FROM shows ORDER BY num ASC LIMIT ? OFFSET ?')
        .bind(limit, offset)
        .all<Record<string, unknown>>(),
    ]);
    const total = Number(countRow?.total || 0);
    return NextResponse.json({
      shows: (result.results || []).map(centralRowToShow),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      backend: 'cloudflare-d1',
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[central-d1] list shows failed', error);
    return jsonError('Central archive is temporarily unavailable', 503);
  }
}
