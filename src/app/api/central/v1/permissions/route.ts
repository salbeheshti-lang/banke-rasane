import { NextResponse } from 'next/server';
import { authenticateCentralRequest, CENTRAL_PERMISSION_KEYS, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'Central D1 database is not configured' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!hasCentralPermission(user, 'manage_users')) return NextResponse.json({ error: 'شما اجازه مشاهده اختیارات را ندارید' }, { status: 403 });
  return NextResponse.json({ permissions: [...CENTRAL_PERMISSION_KEYS] }, { headers: { 'Cache-Control': 'no-store' } });
}
