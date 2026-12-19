import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

export async function POST() {
  return NextResponse.json(
    { error: 'مسیر قدیمی دستیار هوشمند غیرفعال است؛ تحلیل فقط از مسیر تخصصی دکور انجام می‌شود.', code: 'LEGACY_SMART_ASSISTANT_DISABLED' },
    { status: 410, headers: { 'Cache-Control': 'no-store, private' } },
  );
}
