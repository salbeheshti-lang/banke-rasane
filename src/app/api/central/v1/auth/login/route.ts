import { NextResponse } from 'next/server';
import { getCentralDatabase, hashCentralSessionToken, parseCentralPermissions } from '@/lib/central-d1';
import {
  clearLoginFailures,
  getLoginBlock,
  getPasswordProofDescriptor,
  hashClientAddress,
  recordFailedLogin,
  randomHex,
  SESSION_TTL_SECONDS,
  getCentralAuthPepper,
  verifyPepperedPasswordKey,
} from '@/lib/central-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => NextResponse.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store, private', Pragma: 'no-cache' },
});

function userRole(row: { role: string; is_super_admin: number }): 'manager' | 'admin' | 'viewer' | null {
  const role = row.is_super_admin === 1 ? 'manager' : row.role === 'editor' ? 'viewer' : row.role;
  return ['manager', 'admin', 'viewer'].includes(role) ? role as 'manager' | 'admin' | 'viewer' : null;
}


export async function POST(request: Request) {
  try {
    const db = await getCentralDatabase();
    if (!db) return json({ error: 'Central D1 database is not configured' }, 503);

    let body: { username?: unknown; challengeId?: unknown; derivedKey?: unknown };
    try { body = await request.json(); } catch { return json({ error: 'درخواست نامعتبر است' }, 400); }
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const challengeId = typeof body.challengeId === 'string' ? body.challengeId : '';
    const derivedKey = typeof body.derivedKey === 'string' ? body.derivedKey : '';
    const pepper = getCentralAuthPepper();
    if (!pepper) return json({ error: 'Central authentication secret is not configured' }, 503);
    if (!username || username.length > 128 || !/^[a-f0-9]{48}$/i.test(challengeId) || !/^[a-f0-9]{64}$/i.test(derivedKey)) {
      return json({ error: 'نام کاربری یا اطلاعات ورود نامعتبر است' }, 400);
    }

    const now = Math.floor(Date.now() / 1000);
    const ipHash = await hashClientAddress(request);
    const lock = await getLoginBlock(db, ipHash, now);
    if (lock.blocked) return json({ error: 'تلاش‌های ورود موقتاً محدود شده است', retryAfter: lock.retryAfter }, 429);

    // Atomically consume the challenge: a proof cannot be replayed or raced.
    const challenge = await db.prepare(
      'UPDATE login_challenges SET used = 1 WHERE challenge_id = ? AND username = ? AND ip_hash = ? AND used = 0 AND expires_at > ? RETURNING challenge_id',
    ).bind(challengeId, username, ipHash, now).first<{ challenge_id: string }>();
    if (!challenge) {
      await recordFailedLogin(db, ipHash, now);
      return json({ error: 'نام کاربری یا رمز عبور اشتباه است' }, 401);
    }

    const user = await db.prepare(
      'SELECT id, username, password_hash, role, name, job_title, deputy, avatar, phone, created_at, last_seen, must_change_password, is_active, is_super_admin, permissions FROM users WHERE username = ? LIMIT 1',
    ).bind(username).first<{
      id: number; username: string; password_hash: string; role: string; name: string;
      job_title: string; deputy: string; avatar: string; phone: string;
      created_at: number; last_seen: number; must_change_password: number;
      is_active: number; is_super_admin: number; permissions: string;
    }>();

    const descriptor = user && user.is_active === 1 ? getPasswordProofDescriptor(user.password_hash) : null;
    let storedMac = '';
    if (descriptor?.scheme === 'scrypt') storedMac = user!.password_hash.split('$')[5] || '';
    else if (descriptor?.scheme === 'sha256-salted') storedMac = user!.password_hash.split('$')[2] || '';
    else if (descriptor?.scheme === 'sha256-legacy') storedMac = user!.password_hash.split('$')[1] || '';

    const valid = Boolean(
      user && user.is_active === 1 && descriptor && storedMac &&
      await verifyPepperedPasswordKey(pepper, derivedKey, storedMac),
    );
    if (!valid) {
      await recordFailedLogin(db, ipHash, now);
      return json({ error: 'نام کاربری یا رمز عبور اشتباه است' }, 401);
    }

    const role = userRole(user!);
    if (!role) {
      await recordFailedLogin(db, ipHash, now);
      return json({ error: 'سطح دسترسی حساب معتبر نیست' }, 403);
    }

    const token = randomHex(32);
    const expires = now + SESSION_TTL_SECONDS;
    const tokenHash = await hashCentralSessionToken(token);
    await db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)')
      .bind(tokenHash, user!.id, now, expires).run();
    await db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').bind(now, user!.id).run();
    await clearLoginFailures(db, ipHash);

    return json({
      success: true,
      token,
      expiresAt: expires,
      user: {
        id: Number(user!.id),
        username: user!.username,
        role,
        name: user!.name || '',
        jobTitle: user!.job_title || '',
        deputy: user!.deputy || '',
        avatar: user!.avatar || '',
        phone: user!.phone || '',
        createdAt: Number(user!.created_at || 0),
        lastSeen: now,
        mustChangePassword: Boolean(user!.must_change_password),
        isActive: Boolean(user!.is_active),
        isSuperAdmin: Boolean(user!.is_super_admin),
        permissions: parseCentralPermissions(user!.permissions, role),
      },
    });
  } catch (error) {
    console.error('[central-auth] login request failed', error);
    return json({ error: 'سرویس احراز هویت مرکزی موقتاً در دسترس نیست؛ لطفاً کمی بعد دوباره تلاش کنید.', code: 'CENTRAL_AUTH_UNAVAILABLE' }, 503);
  }

}
