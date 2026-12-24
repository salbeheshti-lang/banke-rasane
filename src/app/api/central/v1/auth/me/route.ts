import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const db = await getCentralDatabase();
    if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
    const auth = await authenticateCentralRequest(request);
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const row = await db.prepare(
      'SELECT id, username, name, job_title, deputy, avatar, phone, created_at, last_seen, must_change_password, is_active, is_super_admin, permissions FROM users WHERE id = ? LIMIT 1',
    ).bind(auth.id).first<Record<string, unknown>>();
    if (!row || Number(row.is_active) !== 1) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });



    return NextResponse.json({
      id: Number(row.id),
      username: String(row.username || ''),
      role: auth.role,
      name: String(row.name || ''),
      jobTitle: String(row.job_title || ''),
      deputy: String(row.deputy || ''),
      avatar: String(row.avatar || ''),
      phone: String(row.phone || ''),
      createdAt: Number(row.created_at || 0),
      lastSeen: Number(row.last_seen || 0),
      mustChangePassword: Boolean(row.must_change_password),
      isActive: Boolean(row.is_active),
      isSuperAdmin: Boolean(row.is_super_admin),
      permissions: auth.permissions,
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    console.error('[central-auth] session check failed', error);
    return NextResponse.json({ error: 'بررسی نشست مرکزی موقتاً در دسترس نیست؛ لطفاً دوباره تلاش کنید.', code: 'CENTRAL_SESSION_UNAVAILABLE' }, { status: 503, headers: { 'Cache-Control': 'no-store, private' } });
  }

}
