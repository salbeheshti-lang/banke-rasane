import { NextResponse } from 'next/server';
import { getCentralDatabase } from '@/lib/central-d1';
import {
  getLoginBlock,
  getPasswordProofDescriptor,
  hashClientAddress,
  LOGIN_CHALLENGE_SECONDS,
  randomHex,
} from '@/lib/central-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => NextResponse.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store, private', Pragma: 'no-cache' },
});

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return json({ error: 'Central D1 database is not configured' }, 503);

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

  // Unknown accounts receive a synthetic scrypt descriptor to avoid a fast username-existence oracle.
  const descriptor = user
    ? getPasswordProofDescriptor(user.password_hash)
    : { scheme: 'scrypt' as const, salt: randomHex(16), n: 131072, r: 8, p: 1 };
  const safeDescriptor = descriptor || { scheme: 'scrypt' as const, salt: randomHex(16), n: 131072, r: 8, p: 1 };
  const challengeId = randomHex(24);
  const nonce = randomHex(32);
  await db.prepare(
    'INSERT INTO login_challenges (challenge_id, username, ip_hash, nonce, created_at, expires_at, used) VALUES (?, ?, ?, ?, ?, ?, 0)',
  ).bind(challengeId, username, ipHash, nonce, now, now + LOGIN_CHALLENGE_SECONDS).run();

  return json({ challengeId, nonce, expiresIn: LOGIN_CHALLENGE_SECONDS, ...safeDescriptor });
}
