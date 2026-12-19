import { NextRequest, NextResponse } from 'next/server';
import { gatePermissionAny } from '@/lib/server-auth';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const gate = await gatePermissionAny(request, 'add_shows', 'edit_shows');
  if (!gate.ok) {
    return NextResponse.json(
      { error: gate.reason === 'unauthenticated' ? 'احراز هویت لازم است' : 'برای بررسی هوشمند اطلاعات مجوز افزودن یا ویرایش برنامه لازم است' },
      { status: gate.status },
    );
  }
  return NextResponse.json(
    { error: 'تحلیل هوشمند قدیمی غیرفعال است؛ برای تحلیل دکور به سرور مرکزی متصل شوید.', code: 'LEGACY_SMART_ASSISTANT_DISABLED' },
    { status: 410, headers: { 'Cache-Control': 'no-store, private' } },
  );
}
