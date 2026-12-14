import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const row = await db.prepare(
    'SELECT id, username, role, name, job_title, deputy, avatar, phone, created_at, last_seen, is_active, is_super_admin, permissions FROM users WHERE id = ? LIMIT 1',
  ).bind(user.id).first<Record<string, unknown>>();
  if (!row) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  return NextResponse.json({
    id: Number(row.id),
    username: String(row.username || ''),
    role: user.role,
    name: String(row.name || ''),
    jobTitle: String(row.job_title || ''),
    deputy: String(row.deputy || ''),
    avatar: String(row.avatar || ''),
    phone: String(row.phone || ''),
    createdAt: Number(row.created_at || 0),
    lastSeen: Number(row.last_seen || 0),
    online: Number(row.last_seen || 0) > 0 && Math.floor(Date.now() / 1000) - Number(row.last_seen) < 120,
    isActive: Number(row.is_active) === 1,
    isSuperAdmin: Number(row.is_super_admin) === 1,
    permissions: user.permissions,
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function PUT(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return NextResponse.json({ error: 'اطلاعات پروفایل نامعتبر است' }, { status: 400 });
    body = parsed as Record<string, unknown>;
  } catch { return NextResponse.json({ error: 'اطلاعات پروفایل نامعتبر است' }, { status: 400 }); }

  const current = await db.prepare('SELECT username, name, job_title, deputy, avatar, phone FROM users WHERE id = ? LIMIT 1')
    .bind(user.id).first<Record<string, unknown>>();
  if (!current) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const username = String(body.username ?? current.username).trim();
  if (!username || username.length > 64) return NextResponse.json({ error: 'نام کاربری نمی‌تواند خالی یا بیش از حد طولانی باشد' }, { status: 400 });
  // Only the original system owner may change the login username, and only for their own account.
  if (username !== String(current.username || '') && user.isSuperAdmin !== true) {
    return NextResponse.json({ error: 'تغییر نام کاربری ورود فقط برای مدیر ارشد اصلی و فقط برای حساب خودش مجاز است' }, { status: 403 });
  }
  const duplicate = await db.prepare('SELECT id FROM users WHERE username = ? AND id <> ? LIMIT 1')
    .bind(username, user.id).first();
  if (duplicate) return NextResponse.json({ error: 'این نام کاربری قبلاً استفاده شده است' }, { status: 409 });

  const name = String(body.name ?? current.name ?? '').trim();
  const jobTitle = String(body.jobTitle ?? current.job_title ?? '').trim();
  const deputy = String(body.deputy ?? current.deputy ?? '').trim();
  const avatar = String(body.avatar ?? current.avatar ?? '');
  const phone = String(body.phone ?? current.phone ?? '').trim();
  if (avatar.length > 2_000_000 || name.length > 200 || jobTitle.length > 200 || deputy.length > 200 || phone.length > 40) {
    return NextResponse.json({ error: 'اطلاعات پروفایل بیش از حد مجاز است' }, { status: 400 });
  }

  await db.prepare('UPDATE users SET username = ?, name = ?, job_title = ?, deputy = ?, avatar = ?, phone = ? WHERE id = ?')
    .bind(username, name, jobTitle, deputy, avatar, phone, user.id).run();
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(user.id, username, 'profile_updated', 'user', String(user.id), 'به‌روزرسانی اطلاعات پروفایل یا تصویر کاربری', now).run();

  return NextResponse.json({
    success: true,
    user: { id: user.id, username, role: user.role, name, jobTitle, deputy, avatar, phone, permissions: user.permissions },
  }, { headers: { 'Cache-Control': 'no-store' } });
}
