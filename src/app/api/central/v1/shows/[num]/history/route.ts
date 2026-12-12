import { NextResponse } from 'next/server';
import { authenticateCentralRequest, centralRowToShow, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { centralShowRevisionColumn } from '@/lib/central-shows';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ num: string }> };
const jsonError = (error: string, status: number) => NextResponse.json({ error }, {
  status,
  headers: { 'Cache-Control': 'no-store, private' },
});

function parseSnapshot(value: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export async function GET(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(user, 'edit_shows')) return jsonError('شما اجازه مشاهده تاریخچه تغییرات را ندارید', 403);
  const { num: rawNum } = await context.params;
  const num = Number(rawNum);
  if (!Number.isSafeInteger(num) || num < 1) return jsonError('شماره برنامه نامعتبر است', 400);

  const result = await db.prepare(
    'SELECT id, show_num, user_id, username, changed_fields, before_json, after_json, created_at FROM show_revisions WHERE show_num = ? ORDER BY created_at DESC, id DESC LIMIT 100',
  ).bind(num).all<Record<string, unknown>>();

  const revisions = (result.results || []).map((row) => {
    let changedFields: string[] = [];
    try {
      const parsed = JSON.parse(String(row.changed_fields || '[]'));
      if (Array.isArray(parsed)) changedFields = parsed.filter((field): field is string => typeof field === 'string');
    } catch {}
    const before = parseSnapshot(row.before_json);
    const after = parseSnapshot(row.after_json);
    return {
      id: Number(row.id),
      showNum: Number(row.show_num),
      userId: Number(row.user_id),
      username: String(row.username || ''),
      changedFields,
      before: Object.keys(before).length ? centralRowToShow(before) : {},
      after: Object.keys(after).length ? centralRowToShow(after) : {},
      createdAt: Number(row.created_at || 0),
    };
  });

  return NextResponse.json({ revisions }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(user, 'edit_shows')) return jsonError('شما اجازه بازگردانی اطلاعات را ندارید', 403);

  const { num: rawNum } = await context.params;
  const num = Number(rawNum);
  if (!Number.isSafeInteger(num) || num < 1) return jsonError('شماره برنامه نامعتبر است', 400);

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return jsonError('اطلاعات بازگردانی نامعتبر است', 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonError('اطلاعات بازگردانی نامعتبر است', 400);
  }

  const field = typeof body.field === 'string' ? body.field : '';
  const column = centralShowRevisionColumn(field);
  if (!column) return jsonError('فیلد انتخاب‌شده قابل بازگردانی نیست', 400);
  const revisionId = Number(body.revisionId);
  if (!Number.isSafeInteger(revisionId) || revisionId < 1) return jsonError('شناسه نسخه تاریخی نامعتبر است', 400);

  const revision = await db.prepare(
    'SELECT id, before_json FROM show_revisions WHERE id = ? AND show_num = ? LIMIT 1',
  ).bind(revisionId, num).first<Record<string, unknown>>();
  if (!revision) return jsonError('نسخه تاریخی پیدا نشد', 404);

  const before = await db.prepare('SELECT * FROM shows WHERE num = ? LIMIT 1')
    .bind(num).first<Record<string, unknown>>();
  if (!before) return jsonError('برنامه پیدا نشد', 404);

  const historical = parseSnapshot(revision.before_json);
  if (!Object.prototype.hasOwnProperty.call(historical, column)) {
    return jsonError('مقدار تاریخی این فیلد موجود نیست', 404);
  }

  const previousValue = before[column] ?? null;
  const restoredValue = historical[column] ?? null;
  if (String(previousValue) === String(restoredValue)) {
    return NextResponse.json({ show: centralRowToShow(before), changed: false }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const updatesImageRevision = column === 'images' || column === 'program_images';
  const after = {
    ...before,
    [column]: restoredValue,
    ...(updatesImageRevision ? { image_updated_at: now } : {}),
  };
  try {
    if (updatesImageRevision) {
      await db.prepare('UPDATE shows SET ' + column + ' = ?, image_updated_at = ? WHERE num = ?')
        .bind(restoredValue, now, num).run();
    } else {
      await db.prepare('UPDATE shows SET ' + column + ' = ? WHERE num = ?')
        .bind(restoredValue, num).run();
    }
    await db.prepare(
      'INSERT INTO show_revisions (show_num, user_id, username, changed_fields, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(num, user.id, user.username, JSON.stringify([field]), JSON.stringify(before), JSON.stringify(after), now).run();
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(user.id, user.username, 'restore_show_field', 'show', String(num), 'بازگردانی فیلد ' + field + ' از نسخه ' + revisionId, now).run();

    return NextResponse.json({ show: centralRowToShow(after), changed: true }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('[central-d1] restore show field failed', error);
    return jsonError('بازگردانی اطلاعات برنامه در آرشیو مرکزی ناموفق بود', 503);
  }
}
