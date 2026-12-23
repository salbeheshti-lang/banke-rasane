import { NextResponse } from 'next/server';
import { authenticateCentralRequest } from '@/lib/central-d1';
import { auditB2Bucket } from '@/lib/central-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Manager-only inventory of the real QA B2 bucket.
 * Uses ListObjectsV2 and reports aggregate counts only; no writes or deletes.
 */
export async function GET(request: Request) {
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  if (user.role !== 'manager') {
    return NextResponse.json({ error: 'فقط مدیر اصلی می‌تواند فهرست واقعی فضای B2 را بررسی کند' }, { status: 403 });
  }

  try {
    const audit = await auditB2Bucket();
    return NextResponse.json({
      ...audit,
      readOnly: true,
      note: audit.complete
        ? 'فهرست کامل اشیای واقعی Bucket خوانده شد.'
        : 'سقف صفحات ممیزی رسید؛ شمارش ناقص است و نباید به‌عنوان تعداد کل تلقی شود.',
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    return NextResponse.json({
      error: 'ممیزی فهرست B2 انجام نشد',
      detail: error instanceof Error ? error.message : 'خطای ناشناخته',
      readOnly: true,
    }, { status: 502, headers: { 'Cache-Control': 'no-store, private' } });
  }
}
