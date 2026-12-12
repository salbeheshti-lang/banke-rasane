import { NextResponse } from 'next/server';
import {
  authenticateCentralRequest,
  centralRowToShow,
  getCentralDatabase,
  hasCentralPermission,
} from '@/lib/central-d1';
import {
  CENTRAL_SHOW_COLUMNS,
  centralShowChangedFields,
  serializeCentralShow,
} from '@/lib/central-shows';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ num: string }> };
const jsonError = (error: string, status: number) => NextResponse.json({ error }, {
  status,
  headers: { 'Cache-Control': 'no-store, private' },
});

export async function GET(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  const { num: rawNum } = await context.params;
  const num = Number(rawNum);
  if (!Number.isSafeInteger(num) || num < 1) return jsonError('شماره برنامه نامعتبر است', 400);

  const row = await db.prepare('SELECT * FROM shows WHERE num = ? LIMIT 1')
    .bind(num).first<Record<string, unknown>>();
  if (!row) return jsonError('برنامه پیدا نشد', 404);
  return NextResponse.json({ show: centralRowToShow(row), backend: 'cloudflare-d1' }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function PUT(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(user, 'edit_shows')) return jsonError('دسترسی ویرایش برنامه ندارید', 403);

  const { num: rawNum } = await context.params;
  const num = Number(rawNum);
  if (!Number.isSafeInteger(num) || num < 1) return jsonError('شماره برنامه نامعتبر است', 400);
  const before = await db.prepare('SELECT * FROM shows WHERE num = ? LIMIT 1')
    .bind(num).first<Record<string, unknown>>();
  if (!before) return jsonError('برنامه پیدا نشد', 404);

  let body: unknown;
  try { body = await request.json(); } catch { return jsonError('اطلاعات برنامه نامعتبر است', 400); }
  const input = body && typeof body === 'object' && !Array.isArray(body)
    ? { ...before, ...(body as Record<string, unknown>), num }
    : null;
  const show = serializeCentralShow(input);
  if (!show) return jsonError('اطلاعات برنامه نامعتبر است', 400);

  try {
    const columns = CENTRAL_SHOW_COLUMNS.filter((column) => column !== 'num');
    const values = show.values.slice(1);
    await db.prepare(
      'UPDATE shows SET ' + columns.map((column) => column + ' = ?').join(', ') + ' WHERE num = ?',
    ).bind(...values, num).run();

    const changedFields = centralShowChangedFields(before, show.object);
    const now = Math.floor(Date.now() / 1000);
    if (changedFields.length) {
      await db.prepare(
        'INSERT INTO show_revisions (show_num, user_id, username, changed_fields, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(num, user.id, user.username, JSON.stringify(changedFields), JSON.stringify(before), JSON.stringify(show.object), now).run();
      await db.prepare(
        'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(user.id, user.username, 'update', 'show', String(num), 'ویرایش برنامه: ' + String(show.object.name), now).run();
    }

    return NextResponse.json({ success: true, show: centralRowToShow(show.object), changedFields }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('[central-d1] update show failed', error);
    return jsonError('به‌روزرسانی برنامه در آرشیو مرکزی ناموفق بود', 503);
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(user, 'delete_shows')) return jsonError('دسترسی حذف برنامه ندارید', 403);

  const { num: rawNum } = await context.params;
  const num = Number(rawNum);
  if (!Number.isSafeInteger(num) || num < 1) return jsonError('شماره برنامه نامعتبر است', 400);
  const before = await db.prepare('SELECT * FROM shows WHERE num = ? LIMIT 1')
    .bind(num).first<Record<string, unknown>>();
  if (!before) return jsonError('برنامه پیدا نشد', 404);

  try {
    await db.prepare('DELETE FROM shows WHERE num = ?').bind(num).run();
    const now = Math.floor(Date.now() / 1000);
    await db.prepare(
      'INSERT INTO show_revisions (show_num, user_id, username, changed_fields, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(num, user.id, user.username, JSON.stringify(['deleted']), JSON.stringify(before), '{}', now).run();
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'delete', 'show', String(num), 'حذف برنامه: ' + String(before.name || num), now).run();
    return NextResponse.json({ success: true, num }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[central-d1] delete show failed', error);
    return jsonError('حذف برنامه از آرشیو مرکزی ناموفق بود', 503);
  }
}
