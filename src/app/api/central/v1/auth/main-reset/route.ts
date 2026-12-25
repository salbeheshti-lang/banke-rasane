import { getCloudflareContext } from '@opennextjs/cloudflare';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { timingSafeEqual } from 'node:crypto';
import { hmacHex, randomHex } from '@/lib/central-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type D1Statement = {
  bind: (...values: unknown[]) => D1Statement;
  first: <T>() => Promise<T | null>;
  run: () => Promise<{ meta?: { changes?: number } }>;
};
type D1Database = {
  prepare: (sql: string) => D1Statement;
  batch: (statements: D1Statement[]) => Promise<Array<{ meta?: { changes?: number } }>>;
};
type RecoveryEnv = {
  BANKRESANEH_MAIN_RESET_TOKEN?: string;
  BANKRESANEH_AUTH_PEPPER?: string;
  BANKRESANEH_DB?: D1Database;
};

const json = (body: unknown, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store, private', Pragma: 'no-cache' },
});

// This endpoint is only for a manually dispatched, one-time Main Preview recovery workflow.
// Read every binding from the same request-scoped Cloudflare context to avoid resolving
// the runtime context a second time through shared helpers.
export async function POST(request: Request) {
  const context = getCloudflareContext();
  const env = context.env as RecoveryEnv;
  const expected = env.BANKRESANEH_MAIN_RESET_TOKEN || process.env.BANKRESANEH_MAIN_RESET_TOKEN || '';
  const supplied = request.headers.get('x-main-reset-token') || '';

  if (!/^[a-f0-9]{64}$/i.test(expected) || !/^[a-f0-9]{64}$/i.test(supplied) ||
      !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(supplied, 'hex'))) {
    return json({ error: 'Not found' }, 404);
  }

  const pepper = env.BANKRESANEH_AUTH_PEPPER || '';
  if (!/^[a-f0-9]{64}$/i.test(pepper)) {
    return json({ error: 'Main authentication secret is unavailable or has an invalid format', code: 'AUTH_PEPPER_INVALID' }, 503);
  }
  const db = env.BANKRESANEH_DB;
  if (!db) {
    return json({ error: 'Main D1 binding is unavailable', code: 'D1_BINDING_MISSING' }, 503);
  }

  let body: { password?: unknown };
  try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }
  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < 20 || password.length > 128) return json({ error: 'Password length rejected' }, 400);

  try {
    const account = await db.prepare(
      "SELECT id, username FROM users WHERE id = 1 AND username = 'admin' AND is_active = 1 AND is_super_admin = 1 LIMIT 1",
    ).first<{ id: number; username: string }>();
    if (!account) return json({ error: 'Main administrator account was not found' }, 409);

    const salt = randomHex(16);
    const derived = await scryptAsync(new TextEncoder().encode(password), new Uint8Array(Buffer.from(salt, 'hex')), {
      N: 131072, r: 8, p: 1, dkLen: 32,
    });
    const mac = await hmacHex(pepper, Buffer.from(derived).toString('hex'));
    if (!mac) return json({ error: 'Password verifier generation failed', code: 'PASSWORD_VERIFIER_FAILED' }, 500);

    const now = Math.floor(Date.now() / 1000);
    const stored = `scrypt-peppered$131072$8$1$${salt}$${mac}`;
    // Run the password update, session revocation, challenge cleanup and audit entry
    // in one D1 batch so they commit together or not at all.
    const results = await db.batch([
      db.prepare(
        "UPDATE users SET password_hash = ?, must_change_password = 0, last_seen = ? WHERE id = 1 AND username = 'admin' AND is_active = 1 AND is_super_admin = 1",
      ).bind(stored, now),
      db.prepare('DELETE FROM sessions WHERE user_id = 1'),
      db.prepare("DELETE FROM login_challenges WHERE username = 'admin'"),
      db.prepare(
        'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(1, 'admin', 'admin_password_recovery', 'user', '1', 'Main Preview administrator password recovered through one-time workflow', now),
    ]);

    if (Number(results[0]?.meta?.changes || 0) !== 1) {
      return json({ error: 'Main administrator account was not updated', code: 'ADMIN_UPDATE_NOT_APPLIED' }, 409);
    }

    return json({ success: true, account: 'admin', passwordUpdated: true, previousSessionsRevoked: true });
  } catch (error) {
    // Never log password material, secret values, hashes, or request bodies.
    console.error('[main-admin-recovery] D1 operation failed', error instanceof Error ? error.name : 'UnknownError');
    return json({ error: 'Main administrator recovery transaction failed', code: 'RECOVERY_TRANSACTION_FAILED' }, 503);
  }
}
