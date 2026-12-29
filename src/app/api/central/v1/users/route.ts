import { NextResponse } from 'next/server';
import {
  authenticateCentralRequest,
  getCentralDatabase,
  hasCentralPermission,
  parseCentralPermissions,
  type CentralUser,
} from '@/lib/central-d1';
import { getCentralAuthPepper, hmacHex } from '@/lib/central-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const jsonError = (error: string, status: number) => NextResponse.json({ error }, {
  status,
  headers: { 'Cache-Control': 'no-store, private' },
});

function normalizeRole(row: { role: string; is_super_admin: number }): 'manager' | 'admin' | 'viewer' {
  return row.is_super_admin === 1 ? 'manager' : row.role === 'editor' ? 'viewer' : row.role as 'manager' | 'admin' | 'viewer';
}

function publicUser(row: Record<string, unknown>, viewer: CentralUser) {
  const role = normalizeRole({ role: String(row.role || ''), is_super_admin: Number(row.is_super_admin || 0) });
  const base: Record<string, unknown> = {
    id: Number(row.id),
    username: String(row.username || ''),
    role,
    mustChangePassword: false,
    isActive: Number(row.is_active) === 1,
    isSuperAdmin: Number(row.is_super_admin) === 1,
    permissions: parseCentralPermissions(row.permissions, role),
  };
  // Managers and admins authorized to manage users can view every non-secret profile.
  // Password hashes and password material are never selected or serialized.
  const canViewProfile = viewer.id === Number(row.id) || viewer.role === 'manager' ||
    (viewer.role === 'admin' && hasCentralPermission(viewer, 'manage_users'));
  if (canViewProfile) {
    base.name = String(row.name || '');
    base.phone = String(row.phone || '');
    base.createdAt = Number(row.created_at || 0);
    base.lastSeen = Number(row.last_seen || 0);
    base.online = Number(row.last_seen || 0) > 0 && Math.floor(Date.now() / 1000) - Number(row.last_seen) < 120;
    base.jobTitle = String(row.job_title || '');
    base.deputy = String(row.deputy || '');
    base.avatar = String(row.avatar || '');
  }
  return base;
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const viewer = await authenticateCentralRequest(request);
  if (!viewer) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(viewer, 'manage_users')) return jsonError('شما اجازه مدیریت کاربران را ندارید', 403);

  const result = await db.prepare(
    'SELECT id, username, role, name, job_title, deputy, avatar, phone, created_at, last_seen, must_change_password, is_active, is_super_admin, permissions FROM users ORDER BY id',
  ).all<Record<string, unknown>>();
  return NextResponse.json({ users: (result.results || []).map((row) => publicUser(row, viewer)) }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const actor = await authenticateCentralRequest(request);
  if (!actor) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(actor, 'manage_users')) return jsonError('شما اجازه مدیریت کاربران را ندارید', 403);
  const pepper = getCentralAuthPepper();
  if (!pepper) return jsonError('Central authentication secret is not configured', 503);

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return jsonError('اطلاعات کاربر نامعتبر است', 400);
    body = parsed as Record<string, unknown>;
  } catch { return jsonError('اطلاعات کاربر نامعتبر است', 400); }

  const role = typeof body.role === 'string' ? body.role : 'viewer';
  if (!['admin', 'manager', 'viewer'].includes(role)) return jsonError('نقش انتخاب‌شده معتبر نیست', 400);
  // Only the original owner may create privileged roles or assign their initial permissions.
  if (role !== 'viewer' && !actor.isSuperAdmin) return jsonError('ایجاد حساب ادمین یا مدیر فقط در اختیار مالک اصلی سامانه است', 403);
  if (role === 'admin' && !hasCentralPermission(actor, 'create_admins')) return jsonError('شما اجازه ساخت مدیر جدید ندارید', 403);
  if (role === 'manager' && actor.role !== 'manager') return jsonError('فقط مدیر می‌تواند حساب مدیر ایجاد کند', 403);
  const requestedPermissions = parseCentralPermissions(
    role === 'admin' && !Array.isArray(body.permissions) ? 'NONE' : body.permissions,
    role as CentralUser['role'],
  );
  if (role === 'admin' && actor.role !== 'manager') {
    const elevated = requestedPermissions.filter((permission) => !actor.permissions.includes(permission));
    if (elevated.length) return jsonError('ادمین نمی‌تواند اختیاراتی فراتر از دسترسی‌های خودش به مدیر جدید بدهد', 403);
  }
  if (!actor.isSuperAdmin && requestedPermissions.length > 0) return jsonError('اختصاص اولیه کاربران فقط در اختیار مالک اصلی سامانه است', 403);
  const storedPermissions = requestedPermissions.join(',') || 'NONE';

  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
  const passwordSalt = typeof body.passwordSalt === 'string' ? body.passwordSalt : '';
  const passwordKey = typeof body.passwordKey === 'string' ? body.passwordKey : '';
  const n = Number(body.n), r = Number(body.r), p = Number(body.p);
  if (!username || username.length > 64 || !phone || phone.length > 40) return jsonError('نام کاربری و شماره همراه الزامی است', 400);
  if (!/^[a-f0-9]{32}$/i.test(passwordSalt) || !/^[a-f0-9]{64}$/i.test(passwordKey) || n !== 131072 || r !== 8 || p !== 1) {
    return jsonError('اطلاعات رمزنگاری رمز عبور نامعتبر است', 400);
  }
  const duplicate = await db.prepare('SELECT id FROM users WHERE username = ? LIMIT 1').bind(username).first();
  if (duplicate) return jsonError('نام کاربری تکراری است', 409);

  const mac = await hmacHex(pepper, passwordKey);
  if (!mac) return jsonError('ساخت اعتبارنامه رمز عبور ناموفق بود', 400);
  const passwordHash = `scrypt-peppered$${n}$${r}$${p}$${passwordSalt}$${mac}`;
  const now = Math.floor(Date.now() / 1000);

  try {
    await db.prepare(
      'INSERT INTO users (username, password_hash, role, name, job_title, deputy, phone, created_at, last_seen, must_change_password, is_active, is_super_admin, permissions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, 0, ?)',
    ).bind(
      username, passwordHash, role, String(body.name || '').trim(),
      String(body.jobTitle || '').trim(), String(body.deputy || '').trim(), phone,
      now, storedPermissions,
    ).run();
    const created = await db.prepare(
      'SELECT id, username, role, name, job_title, deputy, avatar, phone, created_at, last_seen, must_change_password, is_active, is_super_admin, permissions FROM users WHERE username = ? LIMIT 1',
    ).bind(username).first<Record<string, unknown>>();
    if (!created) return jsonError('حساب کاربر ایجاد شد اما بازیابی آن ناموفق بود', 503);
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(actor.id, actor.username, 'create_user', 'user', String(created.id), 'Created user "' + username + '" with role "' + role + '"', now).run();
    return NextResponse.json(publicUser(created, actor), { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (/UNIQUE|constraint/i.test(String(error))) return jsonError('نام کاربری تکراری است', 409);
    console.error('[central-d1] create user failed', error);
    return jsonError('ایجاد کاربر در آرشیو مرکزی ناموفق بود', 503);
  }
}
