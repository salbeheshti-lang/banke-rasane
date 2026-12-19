import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

export async function POST() {
  return NextResponse.json(
    { error: 'این مسیر قدیمی غیرفعال است؛ دستیار فقط از مسیر تحلیل تخصصی دکور استفاده می‌کند.', code: 'LEGACY_SMART_ASSISTANT_DISABLED' },
    { status: 410, headers: { 'Cache-Control': 'no-store, private' } },
  );
}
