import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { getPasswordProofDescriptor } from '@/lib/central-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const row = await db.prepare('SELECT password_hash FROM users WHERE id = ? AND is_active = 1 LIMIT 1')
    .bind(user.id).first<{ password_hash: string }>();
  const descriptor = row ? getPasswordProofDescriptor(row.password_hash) : null;
  if (!descriptor) return NextResponse.json({ error: 'قالب رمز حساب نیازمند ورود مجدد است' }, { status: 409 });
  return NextResponse.json(descriptor, { headers: { 'Cache-Control': 'no-store, private' } });
}
