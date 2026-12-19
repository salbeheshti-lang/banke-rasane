import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const user = await authenticateCentralRequest(request);
  if (!user) {
    return NextResponse.json({ error: 'برای استفاده از این مسیر ابتدا وارد شوید.' }, { status: 401 });
  }
  if (user.role !== 'manager' &&
      !hasCentralPermission(user, 'add_shows') &&
      !hasCentralPermission(user, 'edit_shows')) {
    return NextResponse.json({ error: 'برای افزودن یا ویرایش برنامه مجوز لازم است.' }, { status: 403 });
  }
  // این مسیر قدیمی غیرفعال است؛ دستیار فقط از مسیر تحلیل تخصصی دکور استفاده می‌کند.
  return NextResponse.json(
    { error: 'این مسیر قدیمی غیرفعال است؛ دستیار فقط از مسیر تحلیل تخصصی دکور استفاده می‌کند.', code: 'LEGACY_SMART_ASSISTANT_DISABLED' },
    { status: 410, headers: { 'Cache-Control': 'no-store, private' } },
  );
}
