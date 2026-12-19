import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/server-auth';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const user = await requireUser(request);
  if (!user) return NextResponse.json({ error: 'برای تحلیل برنامه ابتدا وارد شوید.' }, { status: 401 });
  if (!user.isSuperAdmin && user.role !== 'manager' && user.role !== 'admin') {
    return NextResponse.json({ error: 'تحلیل دکور فقط در اختیار مدیر و ادمین مجاز است.' }, { status: 403 });
  }
  return NextResponse.json(
    { error: 'تحلیل دکور فقط از مسیر سرور مرکزی انجام می‌شود؛ این مسیر قدیمی غیرفعال است.', code: 'LEGACY_PROGRAM_ANALYSIS_DISABLED' },
    { status: 410, headers: { 'Cache-Control': 'no-store, private' } },
  );
}
