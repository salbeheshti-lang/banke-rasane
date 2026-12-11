import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { getCentralDatabase } from '@/lib/central-d1';
import { getCentralAuthPepper, hmacHex, randomHex } from '@/lib/central-auth';
import { scryptAsync } from '@noble/hashes/scrypt.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function POST(request: Request) {
  let expected = '';
  try { expected = String((getCloudflareContext().env as { BANKRESANEH_QA_RESET_TOKEN?: string }).BANKRESANEH_QA_RESET_TOKEN || ''); } catch { expected = ''; }
  const supplied = request.headers.get('x-qa-reset-token') || '';
  if (!/^[a-f0-9]{64}$/i.test(expected) || !safeEqual(supplied, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'QA D1 is unavailable' }, { status: 503 });
  const pepper = getCentralAuthPepper();
  if (!pepper) return NextResponse.json({ error: 'Auth pepper is unavailable' }, { status: 503 });

  let body: { password?: unknown };
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < 12 || password.length > 128) {
    return NextResponse.json({ error: 'Password must be 12-128 characters' }, { status: 400 });
  }
  const salt = randomHex(16);
  const derived = await scryptAsync(new TextEncoder().encode(password), new Uint8Array(salt.match(/.{2}/g)!.map((v) => Number.parseInt(v, 16))), {
    N: 131072, r: 8, p: 1, dkLen: 32, maxmem: 256 * 1024 * 1024,
  });
  const key = [...derived].map((value) => value.toString(16).padStart(2, '0')).join('');
  const mac = await hmacHex(pepper, key);
  if (!mac) return NextResponse.json({ error: 'Could not create password verifier' }, { status: 400 });
  const passwordHash = `scrypt-peppered$131072$8$1${salt}${mac}`;
  const result = await db.prepare(
    'UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = 1 AND username = ? AND is_active = 1 AND is_super_admin = 1',
  ).bind(passwordHash, 'admin').run();
  const changes = Number((result as { meta?: { changes?: number } })?.meta?.changes || 0);
  if (changes !== 1) return NextResponse.json({ error: 'QA admin account was not updated' }, { status: 409 });

  await db.prepare('DELETE FROM sessions WHERE user_id = 1').run();
  await db.prepare('DELETE FROM login_challenges WHERE username = ?').bind('admin').run();
  return NextResponse.json({ success: true, username: 'admin', sessionsRevoked: true }, {
    headers: { 'Cache-Control': 'no-store, private' },
  });
}
