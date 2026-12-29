import { NextResponse } from 'next/server';
import {
  authenticateCentralRequest,
  getCentralDatabase,
  hasCentralPermission,
  parseCentralPermissions,
  CENTRAL_PERMISSION_KEYS,
  type CentralUser,
  type CentralPermission,
} from '@/lib/central-d1';
import { getCentralAuthPepper, hmacHex } from '@/lib/central-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };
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

export async function PUT(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const actor = await authenticateCentralRequest(request);
  if (!actor) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(actor, 'manage_users')) return jsonError('شما اجازه مدیریت کاربران را ندارید', 403);
  if (!actor.isSuperAdmin) return jsonError('حذف حساب کاربران فقط در اختیار مالک اصلی سامانه است', 403);

  const { id: rawId } = await context.params;
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id < 1) return jsonError('شناسه کاربر نامعتبر است', 400);
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return jsonError('اطلاعات کاربر نامعتبر است', 400);
    body = parsed as Record<string, unknown>;
  } catch { return jsonError('اطلاعات کاربر نامعتبر است', 400); }

  const target = await db.prepare(
    'SELECT id, username, role, name, job_title, deputy, avatar, phone, created_at, last_seen, must_change_password, is_active, is_super_admin, permissions FROM users WHERE id = ? LIMIT 1',
  ).bind(id).first<Record<string, unknown>>();
  if (!target) return jsonError('کاربر یافت نشد', 404);
  // The original system owner is immutable: no manager/admin (including another super-admin)
  // may change this account's role, active state, permissions, password, or profile via user administration.
  if (Number(target.is_super_admin || 0) === 1) return jsonError('حساب مالک سامانه ثابت و غیرقابل تغییر از بخش مدیریت کاربران است', 403);
  const targetRole = normalizeRole({ role: String(target.role || ''), is_super_admin: Number(target.is_super_admin || 0) });

  // Only the original system owner may change another account's role, permissions,
  // active state, or password. The owner account itself is immutable above.
  if (!actor.isSuperAdmin && (body.role !== undefined || body.permissions !== undefined ||
      body.isActive !== undefined || typeof body.passwordKey === 'string' || typeof body.passwordSalt === 'string')) {
    return jsonError('تغییر نقش، اختیارات، وضعیت یا رمز حساب‌ها فقط در اختیار مالک اصلی سامانه است', 403);
  }

  const hasPasswordChange = typeof body.passwordKey === 'string' || typeof body.passwordSalt === 'string';
  if (id === actor.id && (body.role !== undefined || body.isActive !== undefined || hasPasswordChange)) {
    return jsonError('تغییر نقش، تعلیق یا بازنشانی رمز حساب خودتان از این بخش مجاز نیست', 403);
  }
  if (actor.role === 'admin' && targetRole === 'manager' &&
      (body.role !== undefined || body.isActive !== undefined || body.permissions !== undefined || hasPasswordChange)) {
    return jsonError('ادمین اجازه تغییر سطح دسترسی یا وضعیت حساب مدیر را ندارد', 403);
  }

  if (hasPasswordChange) {
    const pepper = getCentralAuthPepper();
    if (!pepper) return jsonError('Central authentication secret is not configured', 503);
    if (Number(target.is_super_admin) === 1 && !actor.isSuperAdmin) return jsonError('بازنشانی رمز مدیر اصلی مجاز نیست', 403);
    const passwordSalt = typeof body.passwordSalt === 'string' ? body.passwordSalt : '';
    const passwordKey = typeof body.passwordKey === 'string' ? body.passwordKey : '';
    const n = Number(body.n), r = Number(body.r), p = Number(body.p);
    if (!/^[a-f0-9]{32}$/i.test(passwordSalt) || !/^[a-f0-9]{64}$/i.test(passwordKey) || n !== 131072 || r !== 8 || p !== 1) {
      return jsonError('اطلاعات رمزنگاری رمز عبور نامعتبر است', 400);
    }
    const mac = await hmacHex(pepper, passwordKey);
    if (!mac) return jsonError('ساخت اعتبارنامه رمز عبور ناموفق بود', 400);
    const passwordHash = `scrypt-peppered$${n}$${r}$${p}$${passwordSalt}$${mac}`;
    const now = Math.floor(Date.now() / 1000);
    await db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').bind(passwordHash, id).run();
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(actor.id, actor.username, 'reset_user_password', 'user', String(id), 'Reset password for "' + String(target.username) + '"', now).run();
    return NextResponse.json({ success: true, message: 'رمز عبور بازنشانی شد' }, { headers: { 'Cache-Control': 'no-store' } });
  }

  let newRole = targetRole;
  if (body.role !== undefined) {
    if (!['admin', 'manager', 'viewer'].includes(String(body.role))) return jsonError('نقش انتخاب‌شده معتبر نیست', 400);
    newRole = String(body.role) as typeof targetRole;
    if (Number(target.is_super_admin) === 1 && String(body.role) !== String(target.role)) return jsonError('مدیر اصلی قابل تنزل سطح دسترسی نیست', 403);
    if (newRole === 'admin' && targetRole !== 'admin' && !hasCentralPermission(actor, 'create_admins')) {
      return jsonError('شما اجازه ارتقا به مدیر را ندارید', 403);
    }
    if (targetRole === 'admin' && newRole !== 'admin' && actor.role !== 'manager') {
      return jsonError('فقط مدیر می‌تواند نقش ادمین را تغییر دهد', 403);
    }
    if (newRole === 'manager' && actor.role !== 'manager') return jsonError('فقط مدیر می‌تواند حساب مدیر ایجاد کند', 403);
  }

  let newActive = Number(target.is_active) === 1;
  if (body.isActive !== undefined) {
    const requestedActive = body.isActive === true || body.isActive === 1 || body.isActive === 'true';
    if (Number(target.is_super_admin) === 1 && !requestedActive) return jsonError('مدیر اصلی قابل تعلیق نیست', 403);
    if (requestedActive !== newActive && !hasCentralPermission(actor, 'suspend_users')) {
      return jsonError('شما اجازه تعلیق کاربران را ندارید', 403);
    }
    newActive = requestedActive;
  }

  let newPermissions = String(target.permissions || '');
  if (Array.isArray(body.permissions)) {
    const canEditTargetPermissions = newRole === 'admin'
      ? actor.role === 'manager' || actor.isSuperAdmin ||
        (targetRole !== 'admin' && actor.role === 'admin' && hasCentralPermission(actor, 'create_admins'))
      : newRole === 'viewer'
        ? actor.role === 'admin' || actor.role === 'manager' || actor.isSuperAdmin
        : actor.role === 'manager' || actor.isSuperAdmin;
    if (!canEditTargetPermissions) return jsonError('اجازه تغییر اختیارات این نقش را ندارید', 403);
    const allowed = newRole === 'viewer' ? ['export_reports'] : [...CENTRAL_PERMISSION_KEYS];
    const requestedPermissions = body.permissions.filter((permission): permission is string =>
      typeof permission === 'string' && allowed.includes(permission as typeof allowed[number]));
    if (newRole === 'admin' && actor.role !== 'manager' && !actor.isSuperAdmin) {
      const elevated = requestedPermissions.filter((permission) => !actor.permissions.includes(permission as CentralPermission));
      if (elevated.length) return jsonError('ادمین نمی‌تواند اختیاراتی فراتر از دسترسی‌های خودش اعطا کند', 403);
    }
    newPermissions = requestedPermissions.join(',') || 'NONE';
  } else if (targetRole !== 'admin' && newRole === 'admin') {
    // A promoted viewer must start with no admin privileges until the manager grants them.
    newPermissions = 'NONE';
  }

  const newName = body.name === undefined ? String(target.name || '') : String(body.name || '').trim();
  const now = Math.floor(Date.now() / 1000);
  await db.prepare('UPDATE users SET name = ?, role = ?, is_active = ?, permissions = ? WHERE id = ?')
    .bind(newName, newRole, newActive ? 1 : 0, newPermissions, id).run();
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(actor.id, actor.username, 'update_user', 'user', String(id), 'Updated user "' + String(target.username) + '"', now).run();

  const updated = await db.prepare(
    'SELECT id, username, role, name, job_title, deputy, avatar, phone, created_at, last_seen, must_change_password, is_active, is_super_admin, permissions FROM users WHERE id = ? LIMIT 1',
  ).bind(id).first<Record<string, unknown>>();
  return NextResponse.json({ success: true, user: updated ? publicUser(updated, actor) : null }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function DELETE(request: Request, context: RouteContext) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const actor = await authenticateCentralRequest(request);
  if (!actor) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(actor, 'manage_users')) return jsonError('شما اجازه مدیریت کاربران را ندارید', 403);

  const { id: rawId } = await context.params;
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id < 1) return jsonError('شناسه کاربر نامعتبر است', 400);
  if (id === actor.id) return jsonError('نمی‌توانید حساب خودتان را حذف کنید', 400);

  const target = await db.prepare('SELECT id, username, role, is_super_admin FROM users WHERE id = ? LIMIT 1')
    .bind(id).first<{ id: number; username: string; role: string; is_super_admin: number }>();
  if (!target) return jsonError('کاربر یافت نشد', 404);
  const targetRole = normalizeRole(target);
  if (target.is_super_admin === 1) return jsonError('مدیر اصلی قابل حذف نیست', 403);
  if (actor.role === 'admin' && targetRole === 'manager' && !actor.isSuperAdmin) return jsonError('ادمین اجازه حذف حساب مدیر را ندارد', 403);
  if (actor.role === 'manager' && targetRole === 'manager' && !actor.isSuperAdmin) return jsonError('مدیر نمی‌تواند حساب مدیر هم‌سطح را حذف کند', 403);

  const now = Math.floor(Date.now() / 1000);
  await db.prepare('DELETE FROM social_bot_credentials WHERE user_id = ?').bind(id).run();
  await db.prepare('DELETE FROM social_official_publishers WHERE user_id = ? OR designated_by = ?').bind(id, id).run();
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
  await db.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(actor.id, actor.username, 'delete_user', 'user', String(id), 'Deleted user "' + target.username + '"', now).run();
  return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } });
}
