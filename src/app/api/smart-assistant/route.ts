import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

export async function POST() {
  return NextResponse.json(
    { error: 'مسیر قدیمی دستیار هوشمند غیرفعال است؛ برای تحلیل فقط از مسیر مرکزی دکور استفاده کنید.', code: 'LEGACY_SMART_ASSISTANT_DISABLED' },
    { status: 410, headers: { 'Cache-Control': 'no-store, private' } },
  );
}
