import { getCloudflareContext } from '@opennextjs/cloudflare';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { timingSafeEqual } from 'node:crypto';
import { getCentralDatabase } from '@/lib/central-d1';
import { getCentralAuthPepper, hmacHex, randomHex } from '@/lib/central-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store, private', Pragma: 'no-cache' },
});

// This endpoint is only for a manually dispatched, one-time Main Preview recovery workflow.
// The workflow provisions a random token, calls this route once, then deletes the token.
export async function POST(request: Request) {
  const context = getCloudflareContext();
  const env = context.env as { BANKRESANEH_MAIN_RESET_TOKEN?: string };
  const expected = env.BANKRESANEH_MAIN_RESET_TOKEN || process.env.BANKRESANEH_MAIN_RESET_TOKEN || '';
  const supplied = request.headers.get('x-main-reset-token') || '';

  if (!/^[a-f0-9]{64}$/i.test(expected) || !/^[a-f0-9]{64}$/i.test(supplied) ||
      !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(supplied, 'hex'))) {
    return json({ error: 'Not found' }, 404);
  }

  const pepper = getCentralAuthPepper();
  const db = await getCentralDatabase();
  if (!pepper || !db) return json({ error: 'Main authentication service unavailable' }, 503);

  let body: { password?: unknown };
  try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }
  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < 20 || password.length > 128) return json({ error: 'Password length rejected' }, 400);

  const account = await db.prepare(
    "SELECT id, username FROM users WHERE id = 1 AND username = 'admin' AND is_active = 1 AND is_super_admin = 1 LIMIT 1",
  ).first<{ id: number; username: string }>();
  if (!account) return json({ error: 'Main administrator account was not found' }, 409);

  const salt = randomHex(16);
  const derived = await scryptAsync(new TextEncoder().encode(password), new Uint8Array(Buffer.from(salt, 'hex')), {
    N: 131072, r: 8, p: 1, dkLen: 32,
  });
  const mac = await hmacHex(pepper, Buffer.from(derived).toString('hex'));
  if (!mac) return json({ error: 'Password verifier generation failed' }, 500);

  const now = Math.floor(Date.now() / 1000);
  const stored = `scrypt-peppered$131072$8$1$${salt}$${mac}`;
  const result = await db.prepare(
    "UPDATE users SET password_hash = ?, must_change_password = 0, last_seen = ? WHERE id = 1 AND username = 'admin' AND is_active = 1 AND is_super_admin = 1",
  ).bind(stored, now).run();
  const meta = result as { meta?: { changes?: number } };
  if (Number(meta.meta?.changes || 0) !== 1) return json({ error: 'Main administrator account was not updated' }, 409);

  await db.prepare('DELETE FROM sessions WHERE user_id = 1').run();
  await db.prepare("DELETE FROM login_challenges WHERE username = 'admin'").run();
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(1, 'admin', 'admin_password_recovery', 'user', '1', 'Main Preview administrator password recovered through one-time workflow', now).run();

  return json({ success: true, account: 'admin', passwordUpdated: true, previousSessionsRevoked: true });
}
