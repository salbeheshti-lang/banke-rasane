import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!hasCentralPermission(user, 'view_activity')) return NextResponse.json({ error: 'شما اجازه مشاهده فعالیت کاربران را ندارید' }, { status: 403 });

  const url = new URL(request.url);
  const limit = Math.max(1, Math.min(500, Number.parseInt(url.searchParams.get('limit') || '100', 10) || 100));
  const result = await db.prepare(
    'SELECT id, user_id AS userId, username, action, target_type AS targetType, target_id AS targetId, details, created_at AS createdAt FROM activity_log ORDER BY created_at DESC, id DESC LIMIT ?',
  ).bind(limit).all<Record<string, unknown>>();
  return NextResponse.json({ logs: result.results || [] }, { headers: { 'Cache-Control': 'no-store' } });
}
