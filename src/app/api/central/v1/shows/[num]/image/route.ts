import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { presignB2 } from '@/lib/central-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ num: string }> };

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

/**
 * Resolve the primary artwork attached to an archive record.
 * image_key accepts either a media_objects UUID or its exact object_key;
 * arbitrary bucket paths are never signed directly from user input.
 */
export async function GET(request: Request, context: Context) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);

  const { num: rawNum } = await context.params;
  const num = Number(rawNum);
  if (!Number.isSafeInteger(num) || num < 1) return fail('شماره برنامه معتبر نیست', 400);

  const show = await db.prepare('SELECT image_key FROM shows WHERE num = ? LIMIT 1')
    .bind(num).first<{ image_key: string }>();
  if (!show) return fail('برنامه پیدا نشد', 404);
  const imageKey = String(show.image_key || '').trim();
  if (!imageKey) return fail('تصویر اصلی برای این برنامه ثبت نشده است', 404);

  const media = await db.prepare(
    "SELECT object_key, mime_type FROM media_objects WHERE deleted_at IS NULL AND media_type = 'image' AND (id = ? OR object_key = ?) LIMIT 1",
  ).bind(imageKey, imageKey).first<{ object_key: string; mime_type: string }>();
  if (!media) return fail('رکورد تصویر در فضای رسانه پیدا نشد', 404);

  try {
    const signedUrl = await presignB2('GET', media.object_key, '', '', 300);
    return NextResponse.redirect(signedUrl, {
      status: 302,
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    console.error('[central-show-image] signing failed', error);
    return fail('دریافت لینک تصویر از فضای ذخیره‌سازی ناموفق بود', 503);
  }
}
