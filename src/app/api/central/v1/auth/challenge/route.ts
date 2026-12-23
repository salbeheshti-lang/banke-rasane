import { NextResponse } from 'next/server';
import { getCentralDatabase } from '@/lib/central-d1';
import {
  getCentralAuthPepper,
  getLoginBlock,
  getPasswordProofDescriptor,
  hashClientAddress,
  hmacHex,
  LOGIN_CHALLENGE_SECONDS,
  randomHex,
} from '@/lib/central-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => NextResponse.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store, private', Pragma: 'no-cache' },
});

async function migrateVerifierToPeppered(
  db: { prepare: (sql: string) => { bind: (...values: unknown[]) => { run: () => Promise<unknown> } } },
  username: string,
  stored: string,
  pepper: string,
): Promise<string | null> {
  const alreadyPeppered = getPasswordProofDescriptor(stored);
  if (alreadyPeppered) return stored;

  let next = '';
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 6 || !/^[a-f0-9]{32}$/i.test(parts[4]) ||
        !/^[a-f0-9]{64}$/i.test(parts[5])) return null;
    const n = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
    if (!Number.isSafeInteger(n) || n < 32768 || n > 262144 || (n & (n - 1)) !== 0 || r !== 8 || p !== 1) return null;
    const mac = await hmacHex(pepper, parts[5]);
    if (!mac) return null;
    next = `scrypt-peppered$${n}$${r}$${p}$${parts[4]}$${mac}`;
  } else if (stored.includes('$')) {
    const parts = stored.split('$');
    if (parts.length !== 2 || !parts[0] || !/^[a-f0-9]{64}$/i.test(parts[1])) return null;
    const mac = await hmacHex(pepper, parts[1]);
    if (!mac) return null;
    next = `sha256-salted-peppered$${parts[0]}$${mac}`;
  } else {
    if (!/^[a-f0-9]{64}$/i.test(stored)) return null;
    const mac = await hmacHex(pepper, stored);
    if (!mac) return null;
    next = `sha256-legacy-peppered$${mac}`;
  }

  await db.prepare('UPDATE users SET password_hash = ? WHERE username = ? AND password_hash = ?')
    .bind(next, username, stored).run();
  return next;
}

export async function POST(request: Request) {
  try {
    const db = await getCentralDatabase();
    if (!db) return json({ error: 'Central D1 database is not configured' }, 503);
    const pepper = getCentralAuthPepper();
    if (!pepper) return json({ error: 'Central authentication secret is not configured' }, 503);

    let body: { username?: unknown };
    try { body = await request.json(); } catch { return json({ error: 'درخواست نامعتبر است' }, 400); }
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    if (!username || username.length > 128) return json({ error: 'نام کاربری نامعتبر است' }, 400);

    const now = Math.floor(Date.now() / 1000);
    const ipHash = await hashClientAddress(request);
    const lock = await getLoginBlock(db, ipHash, now);
    if (lock.blocked) return json({ error: 'تلاش‌های ورود موقتاً محدود شده است', retryAfter: lock.retryAfter }, 429);
    await db.prepare('DELETE FROM login_challenges WHERE expires_at <= ? OR used = 1').bind(now).run();
    const activeChallenges = await db.prepare('SELECT COUNT(*) AS total FROM login_challenges WHERE ip_hash = ? AND expires_at > ? AND used = 0')
      .bind(ipHash, now).first<{ total: number }>();
    if (Number(activeChallenges?.total || 0) >= 10) return json({ error: 'درخواست‌های ورود بیش از حد است؛ کمی بعد دوباره تلاش کنید' }, 429);

    const user = await db.prepare(
      'SELECT password_hash FROM users WHERE username = ? AND is_active = 1 LIMIT 1',
    ).bind(username).first<{ password_hash: string }>();

    let descriptor = user
      ? getPasswordProofDescriptor(user.password_hash)
      : null;
    if (user && !descriptor) {
      const migrated = await migrateVerifierToPeppered(db, username, user.password_hash, pepper);
      descriptor = migrated ? getPasswordProofDescriptor(migrated) : null;
    }
    // Unknown accounts receive a synthetic scrypt descriptor to avoid a fast username-existence oracle.
    const safeDescriptor = descriptor || { scheme: 'scrypt' as const, salt: randomHex(16), n: 131072, r: 8, p: 1 };
    if (user && !descriptor) return json({ error: 'قالب رمز حساب پشتیبانی نمی‌شود' }, 503);

    const challengeId = randomHex(24);
    const nonce = randomHex(32);
    await db.prepare(
      'INSERT INTO login_challenges (challenge_id, username, ip_hash, nonce, created_at, expires_at, used) VALUES (?, ?, ?, ?, ?, ?, 0)',
    ).bind(challengeId, username, ipHash, nonce, now, now + LOGIN_CHALLENGE_SECONDS).run();

    return json({ challengeId, expiresIn: LOGIN_CHALLENGE_SECONDS, ...safeDescriptor });
  } catch (error) {
    console.error('[central-auth] challenge request failed', error);
    return json({ error: 'سرویس احراز هویت مرکزی موقتاً در دسترس نیست؛ لطفاً کمی بعد دوباره تلاش کنید.', code: 'CENTRAL_AUTH_UNAVAILABLE' }, 503);
  }

}
