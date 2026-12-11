import { getCloudflareContext } from '@opennextjs/cloudflare';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { timingSafeEqual } from 'node:crypto';
import { getCentralDatabase } from '@/lib/central-d1';
import { getCentralAuthPepper, hmacHex, randomHex } from '@/lib/central-auth';

// QA-only recovery endpoint; the one-time token is provisioned and removed by the recovery workflow.
// The recovery workflow verifies login with the same @noble scrypt implementation used by the browser.
// Recovery runs only against the isolated QA Worker and QA D1 database.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store, private', Pragma: 'no-cache' },
});

export async function POST(request: Request) {
  const context = getCloudflareContext();
  const env = context.env as { BANKRESANEH_QA_RESET_TOKEN?: string };
  // OpenNext exposes Worker bindings through context.env. The compatibility flag
  // This recovery endpoint is restricted to the QA-only workflow.
  // also mirrors bindings into process.env; use it as a defensive fallback.
  const expected = env.BANKRESANEH_QA_RESET_TOKEN || process.env.BANKRESANEH_QA_RESET_TOKEN || '';
  const supplied = request.headers.get('x-qa-reset-token') || '';
  if (!/^[a-f0-9]{64}$/i.test(expected) || !/^[a-f0-9]{64}$/i.test(supplied) ||
      !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(supplied, 'hex'))) {
    return json({ error: 'Not found' }, 404);
  }

  const pepper = getCentralAuthPepper();
  const db = await getCentralDatabase();
  if (!pepper || !db) return json({ error: 'QA auth service unavailable' }, 503);

  let body: { password?: unknown };
  try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }
  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < 20 || password.length > 128) return json({ error: 'Password length rejected' }, 400);

  const salt = randomHex(16);
  const derived = await scryptAsync(new TextEncoder().encode(password), new Uint8Array(Buffer.from(salt, 'hex')), {
    N: 131072, r: 8, p: 1, dkLen: 32,
  });
  const derivedHex = Buffer.from(derived).toString('hex');
  const mac = await hmacHex(pepper, derivedHex);
  if (!mac) return json({ error: 'Password verifier generation failed' }, 500);

  const now = Math.floor(Date.now() / 1000);
  const stored = `scrypt-peppered$131072$8$1$${salt}$${mac}`;
  const result = await db.prepare(
    "UPDATE users SET password_hash = ?, must_change_password = 0, last_seen = ? WHERE id = 1 AND username = 'admin' AND is_active = 1 AND is_super_admin = 1",
  ).bind(stored, now).run();
  const meta = result as { meta?: { changes?: number } };
  if (Number(meta.meta?.changes || 0) !== 1) return json({ error: 'QA admin account was not updated' }, 409);

  await db.prepare('DELETE FROM sessions WHERE user_id = 1').run();
  await db.prepare("DELETE FROM login_challenges WHERE username = 'admin'").run();
  return json({ success: true, account: 'admin', passwordUpdated: true, previousSessionsRevoked: true });
}

// No behavior change: this comment-only commit retriggers the isolated QA recovery workflow.
}