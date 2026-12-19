import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

export async function POST() {
  return NextResponse.json(
    { error: 'مسیر قدیمی تحلیل برنامه غیرفعال است؛ تحلیل فقط از مسیر مرکزی و محدود به دکور انجام می‌شود.', code: 'LEGACY_PROGRAM_ANALYSIS_DISABLED' },
    { status: 410, headers: { 'Cache-Control': 'no-store, private' } },
  );
}
