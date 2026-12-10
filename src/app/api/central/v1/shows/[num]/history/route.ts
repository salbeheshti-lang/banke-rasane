import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: { params: Promise<{ num: string }> }) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!hasCentralPermission(user, 'edit_shows')) return NextResponse.json({ error: 'شما اجازه مشاهده تاریخچه تغییرات را ندارید' }, { status: 403 });
  const { num: rawNum } = await context.params;
  const num = Number(rawNum);
  if (!Number.isSafeInteger(num) || num < 1) return NextResponse.json({ error: 'شماره برنامه نامعتبر است' }, { status: 400 });

  const result = await db.prepare(
    'SELECT id, show_num, user_id, username, changed_fields, before_json, after_json, created_at FROM show_revisions WHERE show_num = ? ORDER BY created_at DESC, id DESC LIMIT 100',
  ).bind(num).all<Record<string, unknown>>();

  const revisions = (result.results || []).map((row) => {
    let changedFields: string[] = [];
    let before: Record<string, unknown> = {};
    let after: Record<string, unknown> = {};
    try { const parsed = JSON.parse(String(row.changed_fields || '[]')); if (Array.isArray(parsed)) changedFields = parsed; } catch {}
    try { const parsed = JSON.parse(String(row.before_json || '{}')); if (parsed && typeof parsed === 'object') before = parsed; } catch {}
    try { const parsed = JSON.parse(String(row.after_json || '{}')); if (parsed && typeof parsed === 'object') after = parsed; } catch {}
    return {
      id: Number(row.id),
      showNum: Number(row.show_num),
      userId: Number(row.user_id),
      username: String(row.username || ''),
      changedFields,
      before,
      after,
      createdAt: Number(row.created_at || 0),
    };
  });

  return NextResponse.json({ revisions }, { headers: { 'Cache-Control': 'no-store' } });
}
