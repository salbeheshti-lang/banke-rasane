import { getCentralDatabase } from '@/lib/central-d1';

type D1Statement = {
  bind: (...values: unknown[]) => D1Statement;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  run: () => Promise<unknown>;
};
type D1Database = { prepare: (sql: string) => D1Statement };

export type PasswordProofDescriptor =
  | { scheme: 'scrypt'; salt: string; n: number; r: number; p: number }
  | { scheme: 'sha256-salted'; salt: string }
  | { scheme: 'sha256-legacy' };

export const LOGIN_WINDOW_SECONDS = 900;
export const LOGIN_BLOCK_SECONDS = 180;
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_CHALLENGE_SECONDS = 120;
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export function randomHex(bytes: number): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return [...data].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(value: string): Uint8Array | null {
  if (!/^(?:[a-f0-9]{2})+$/i.test(value)) return null;
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

export function getPasswordProofDescriptor(stored: string): PasswordProofDescriptor | null {
  if (typeof stored !== 'string') return null;
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 6) return null;
    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (!Number.isSafeInteger(n) || n < 32768 || n > 262144 || (n & (n - 1)) !== 0 ||
        !Number.isSafeInteger(r) || r !== 8 || !Number.isSafeInteger(p) || p !== 1 ||
        !/^[a-f0-9]{32}$/i.test(parts[4]) || !/^[a-f0-9]{64}$/i.test(parts[5])) return null;
    return { scheme: 'scrypt', salt: parts[4], n, r, p };
  }
  if (stored.includes('$')) {
    const parts = stored.split('$');
    if (parts.length !== 2 || !parts[0] || !/^[a-f0-9]{64}$/i.test(parts[1])) return null;
    return { scheme: 'sha256-salted', salt: parts[0] };
  }
  if (/^[a-f0-9]{64}$/i.test(stored)) return { scheme: 'sha256-legacy' };
  return null;
}

export async function makePasswordProof(
  verifierHex: string,
  challengeId: string,
  username: string,
  nonce: string,
): Promise<boolean> {
  const verifier = hexToBytes(verifierHex);
  const nonceBytes = hexToBytes(nonce);
  if (!verifier || !nonceBytes || verifier.length !== 32) return false;
  const key = await crypto.subtle.importKey('raw', verifier, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const message = new TextEncoder().encode('bankresaneh-login-v1\n' + challengeId + '\n' + username + '\n' + nonce);
  // The client sends the MAC; this helper is used by the login handler to verify it.
  return false;
}

export async function verifyPasswordProof(
  verifierHex: string,
  challengeId: string,
  username: string,
  nonce: string,
  proofHex: string,
): Promise<boolean> {
  const verifier = hexToBytes(verifierHex);
  const proof = hexToBytes(proofHex);
  if (!verifier || !proof || verifier.length !== 32 || proof.length !== 32) return false;
  const key = await crypto.subtle.importKey('raw', verifier, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const message = new TextEncoder().encode('bankresaneh-login-v1\n' + challengeId + '\n' + username + '\n' + nonce);
  return crypto.subtle.verify('HMAC', key, proof, message);
}

export async function hashClientAddress(request: Request): Promise<string> {
  // Cloudflare sets CF-Connecting-IP at its edge; never trust a caller-supplied X-Forwarded-For.
  const address = request.headers.get('cf-connecting-ip') || 'unknown';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address));
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export async function getLoginBlock(db: D1Database, ipHash: string, now: number) {
  const row = await db.prepare(
    'SELECT failure_count, first_attempt, blocked_until FROM login_rate_limits WHERE ip_hash = ? LIMIT 1',
  ).bind(ipHash).first<{ failure_count: number; first_attempt: number; blocked_until: number }>();
  if (!row) return { blocked: false, retryAfter: 0 };
  if (Number(row.blocked_until) > now) {
    return { blocked: true, retryAfter: Number(row.blocked_until) - now };
  }
  if (now - Number(row.first_attempt) > LOGIN_WINDOW_SECONDS || Number(row.blocked_until) > 0) {
    await db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').bind(ipHash).run();
  }
  return { blocked: false, retryAfter: 0 };
}

export async function recordFailedLogin(db: D1Database, ipHash: string, now: number) {
  await db.prepare(`
    INSERT INTO login_rate_limits (ip_hash, failure_count, first_attempt, blocked_until)
    VALUES (?, 1, ?, 0)
    ON CONFLICT(ip_hash) DO UPDATE SET
      failure_count = CASE
        WHEN ? - first_attempt > ? OR blocked_until > 0 THEN 1
        ELSE failure_count + 1
      END,
      first_attempt = CASE
        WHEN ? - first_attempt > ? OR blocked_until > 0 THEN ?
        ELSE first_attempt
      END,
      blocked_until = CASE
        WHEN (CASE WHEN ? - first_attempt > ? OR blocked_until > 0 THEN 1 ELSE failure_count + 1 END) >= ?
          THEN ? + ?
        ELSE 0
      END
  `).bind(
    ipHash, now,
    now, LOGIN_WINDOW_SECONDS,
    now, LOGIN_WINDOW_SECONDS, now,
    now, LOGIN_WINDOW_SECONDS, LOGIN_MAX_FAILURES,
    now, LOGIN_BLOCK_SECONDS,
  ).run();
}

export async function clearLoginFailures(db: D1Database, ipHash: string) {
  await db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').bind(ipHash).run();
}

export function getCentralAuthDatabase() {
  return getCentralDatabase();
}
