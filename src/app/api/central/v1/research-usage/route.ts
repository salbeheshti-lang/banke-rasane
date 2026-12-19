import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { getTavilyUsageSnapshot } from '@/lib/research-provider-orchestrator';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  if (user.role !== 'manager' && user.role !== 'admin') {
    return NextResponse.json({ error: 'نمایش سهمیه پژوهش فقط برای مدیر و ادمین مجاز است.' }, { status: 403 });
  }
  const usage = await getTavilyUsageSnapshot(db);
  return NextResponse.json(usage, { headers: { 'Cache-Control': 'no-store, private' } });
}
