import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

export async function POST() {
  return NextResponse.json(
    { error: 'تحلیل دکور فقط از مسیر سرور مرکزی انجام می‌شود؛ این مسیر قدیمی غیرفعال است.', code: 'LEGACY_PROGRAM_ANALYSIS_DISABLED' },
    { status: 410, headers: { 'Cache-Control': 'no-store, private' } },
  );
}
