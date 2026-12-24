import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function dateBoundary(value: string | null, endOfDay = false): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(value + (endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z'));
  return Number.isFinite(time) ? Math.floor(time / 1000) : null;
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!hasCentralPermission(user, 'view_activity')) return NextResponse.json({ error: 'شما اجازه مشاهده فعالیت کاربران را ندارید' }, { status: 403 });

  const url = new URL(request.url);
  const requestedPage = Number.parseInt(url.searchParams.get('page') || '1', 10);
  const requestedPageSize = Number.parseInt(url.searchParams.get('pageSize') || url.searchParams.get('limit') || '50', 10);
  const page = Number.isFinite(requestedPage) ? Math.max(1, Math.min(1_000_000, requestedPage)) : 1;
  const pageSize = Number.isFinite(requestedPageSize) ? Math.max(1, Math.min(200, requestedPageSize)) : 50;
  const offset = (page - 1) * pageSize;
  const action = (url.searchParams.get('action') || '').trim();
  const userId = (url.searchParams.get('userId') || '').trim();
  const query = (url.searchParams.get('q') || '').trim().slice(0, 160);
  const from = dateBoundary(url.searchParams.get('from'));
  const to = dateBoundary(url.searchParams.get('to'), true);

  const clauses: string[] = [];
  const values: Array<string | number> = [];
  // Developer-contact audit events are private to the protected super-admin.
  if (!user.isSuperAdmin) clauses.push("a.action <> 'developer_contact_sent'");
  if (action) { clauses.push('a.action = ?'); values.push(action); }
  if (userId && /^\d+$/.test(userId)) { clauses.push('a.user_id = ?'); values.push(Number(userId)); }
  if (from !== null) { clauses.push('a.created_at >= ?'); values.push(from); }
  if (to !== null) { clauses.push('a.created_at <= ?'); values.push(to); }
  if (query) {
    clauses.push("(a.username LIKE ? OR a.action LIKE ? OR a.target_type LIKE ? OR a.target_id LIKE ? OR a.details LIKE ? OR u.name LIKE ? OR s.name LIKE ?)");
    const pattern = '%' + query.replace(/[\\%_]/g, '\\$&') + '%';
    values.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
  }
  const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';

  // Avoid COUNT(*) across the entire activity history on every page/filter change.
  // Large audit tables can exceed the D1 daily row-read budget and make the archive unavailable.
  const activityVisibility = user.isSuperAdmin ? '' : " AND a.action <> 'developer_contact_sent'";
  const [result, usersResult, actionsResult] = await Promise.all([
    db.prepare(
      'SELECT a.id, a.user_id AS userId, a.username, a.action, a.target_type AS targetType, a.target_id AS targetId, a.details, a.created_at AS createdAt, u.name AS userName, u.avatar AS userAvatar, u.role AS userRole, s.name AS targetName FROM activity_log a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN shows s ON a.target_type = \'show\' AND CAST(s.num AS TEXT) = a.target_id' +
      where + ' ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?',
    ).bind(...values, pageSize + 1, offset).all<Record<string, unknown>>(),
    // Restrict the filter dropdown to users with visible activity, but use the
    // (user_id, action) index for existence checks instead of DISTINCT-scanning
    // the entire activity history on every page request.
    db.prepare(
      'SELECT u.id AS userId, u.username, u.name AS userName FROM users u WHERE EXISTS (SELECT 1 FROM activity_log a WHERE a.user_id = u.id' + activityVisibility + ') ORDER BY userName, u.username',
    ).all<Record<string, unknown>>(),
    // The filter dropdown needs recent action types, not a full DISTINCT scan of the audit table.
    // Read at most the newest 1,000 indexed events, then deduplicate that bounded sample.
    db.prepare('SELECT DISTINCT action FROM (SELECT action FROM activity_log ORDER BY created_at DESC, id DESC LIMIT 1000) recent WHERE action IS NOT NULL AND action <> \'\'' + (!user.isSuperAdmin ? " AND action <> 'developer_contact_sent'" : '') + ' ORDER BY action')
      .all<{ action: string }>(),
  ]);

  const fetchedLogs = result.results || [];
  const hasMore = fetchedLogs.length > pageSize;
  return NextResponse.json({
    logs: hasMore ? fetchedLogs.slice(0, pageSize) : fetchedLogs,
    page,
    pageSize,
    hasMore,
    users: usersResult.results || [],
    actions: (actionsResult.results || []).map((row) => row.action),
  }, { headers: { 'Cache-Control': 'no-store, private' } });
}
