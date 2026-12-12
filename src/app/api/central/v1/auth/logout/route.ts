import { NextResponse } from 'next/server';
import { getCentralDatabase, hashCentralSessionToken } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const authorization = request.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (token && token.length <= 512) {
    const tokenHash = await hashCentralSessionToken(token);
    await db.prepare('DELETE FROM sessions WHERE token = ?').bind(tokenHash).run();
  }
  return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store, private' } });
}
