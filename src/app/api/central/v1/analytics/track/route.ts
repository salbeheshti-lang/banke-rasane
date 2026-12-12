import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ACTIONS = new Set([
  'view_show', 'export_pdf', 'export_excel', 'publish_show',
  'open_show_details', 'login', 'logout', 'profile_updated',
]);

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let body: unknown;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: 'درخواست نامعتبر است' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'درخواست نامعتبر است' }, { status: 400 });
  }
  const input = body as Record<string, unknown>;
  const action = typeof input.action === 'string' ? input.action.trim() : '';
  const targetType = typeof input.targetType === 'string' ? input.targetType.trim().slice(0, 40) : 'show';
  const targetId = typeof input.targetId === 'string' || typeof input.targetId === 'number'
    ? String(input.targetId).trim().slice(0, 100) : '';
  const details = typeof input.details === 'string' ? input.details.trim().slice(0, 500) : '';
  if (!ACTIONS.has(action)) return NextResponse.json({ error: 'عملیات آماری معتبر نیست' }, { status: 400 });

  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(user.id, user.username, action, targetType || 'show', targetId, details, now).run();
  return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } });
}
