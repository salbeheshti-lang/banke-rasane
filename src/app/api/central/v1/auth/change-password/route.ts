import { NextResponse } from 'next/server';
import {
  authenticateCentralRequest,
  getCentralDatabase,
  hashCentralSessionToken,
  parseCentralPermissions,
} from '@/lib/central-d1';
import {
  getCentralAuthPepper,
  getPasswordProofDescriptor,
  hmacHex,
  randomHex,
  SESSION_TTL_SECONDS,
  verifyPepperedPasswordKey,
} from '@/lib/central-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PUT(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const pepper = getCentralAuthPepper();
  if (!pepper) return NextResponse.json({ error: 'Central authentication secret is not configured' }, { status: 503 });

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return NextResponse.json({ error: 'اطلاعات رمز عبور نامعتبر است' }, { status: 400 });
    body = parsed as Record<string, unknown>;
  } catch { return NextResponse.json({ error: 'اطلاعات رمز عبور نامعتبر است' }, { status: 400 }); }

  const oldPasswordKey = typeof body.oldPasswordKey === 'string' ? body.oldPasswordKey : '';
  const passwordSalt = typeof body.passwordSalt === 'string' ? body.passwordSalt : '';
  const passwordKey = typeof body.passwordKey === 'string' ? body.passwordKey : '';
  const n = Number(body.n), r = Number(body.r), p = Number(body.p);
  if (!/^[a-f0-9]{64}$/i.test(oldPasswordKey) || !/^[a-f0-9]{32}$/i.test(passwordSalt) ||
      !/^[a-f0-9]{64}$/i.test(passwordKey) || n !== 131072 || r !== 8 || p !== 1) {
    return NextResponse.json({ error: 'اطلاعات رمزنگاری رمز عبور نامعتبر است' }, { status: 400 });
  }

  const row = await db.prepare('SELECT password_hash FROM users WHERE id = ? AND is_active = 1 LIMIT 1')
    .bind(user.id).first<{ password_hash: string }>();
  const descriptor = row ? getPasswordProofDescriptor(row.password_hash) : null;
  let storedMac = '';
  if (descriptor?.scheme === 'scrypt') storedMac = row!.password_hash.split('$')[5] || '';
  else if (descriptor?.scheme === 'sha256-salted') storedMac = row!.password_hash.split('$')[2] || '';
  else if (descriptor?.scheme === 'sha256-legacy') storedMac = row!.password_hash.split('$')[1] || '';
  const oldValid = Boolean(descriptor && storedMac && await verifyPepperedPasswordKey(pepper, oldPasswordKey, storedMac));
  if (!oldValid) return NextResponse.json({ error: 'رمز فعلی نادرست است' }, { status: 401 });

  const newMac = await hmacHex(pepper, passwordKey);
  if (!newMac) return NextResponse.json({ error: 'ساخت اعتبارنامه رمز عبور ناموفق بود' }, { status: 400 });
  const newHash = `scrypt-peppered$${n}$${r}$${p}$${passwordSalt}$${newMac}`;
  const now = Math.floor(Date.now() / 1000);
  await db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0, last_seen = ? WHERE id = ?')
    .bind(newHash, now, user.id).run();
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();

  const token = randomHex(32);
  const tokenHash = await hashCentralSessionToken(token);
  const expiresAt = now + SESSION_TTL_SECONDS;
  await db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, user.id, now, expiresAt).run();
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(user.id, user.username, 'change_password', 'user', String(user.id), 'changed own password', now).run();

  const refreshed = await db.prepare(
    'SELECT id, username, role, name, job_title, deputy, avatar, phone, created_at, last_seen, must_change_password, is_active, is_super_admin, permissions FROM users WHERE id = ? LIMIT 1',
  ).bind(user.id).first<Record<string, unknown>>();
  const role = Number(refreshed?.is_super_admin) === 1 ? 'manager' : refreshed?.role === 'editor' ? 'viewer' : refreshed?.role;
  return NextResponse.json({
    success: true,
    token,
    expiresAt,
    user: {
      id: user.id,
      username: user.username,
      role,
      name: String(refreshed?.name || ''),
      jobTitle: String(refreshed?.job_title || ''),
      deputy: String(refreshed?.deputy || ''),
      avatar: String(refreshed?.avatar || ''),
      phone: String(refreshed?.phone || ''),
      createdAt: Number(refreshed?.created_at || 0),
      lastSeen: now,
      mustChangePassword: false,
      isActive: true,
      isSuperAdmin: Boolean(refreshed?.is_super_admin),
      permissions: parseCentralPermissions(refreshed?.permissions, role as 'manager' | 'admin' | 'viewer'),
    },
  }, { headers: { 'Cache-Control': 'no-store, private' } });
}
