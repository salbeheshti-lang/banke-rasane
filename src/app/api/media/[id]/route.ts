import { NextResponse } from 'next/server';
import { getCentralDatabase } from '@/lib/central-d1';
import { presignB2 } from '@/lib/central-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };
type MediaRow = { object_key: string; mime_type: string; media_type: string };

export async function GET(_request: Request, context: Context) {
  const { id } = await context.params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return NextResponse.json({ error: 'شناسه رسانه معتبر نیست' }, { status: 400 });
  }
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'فضای رسانه مرکزی در دسترس نیست' }, { status: 503 });
  const media = await db.prepare(
    "SELECT object_key, mime_type, media_type FROM media_objects WHERE id = ? AND media_type IN ('image','images','video','videos','social-videos') AND deleted_at IS NULL LIMIT 1",
  ).bind(id).first<MediaRow>();
  if (!media) return NextResponse.json({ error: 'تصویر پیدا نشد' }, { status: 404 });
  try {
    const signedUrl = await presignB2('GET', media.object_key, '', '', ['video', 'videos', 'social-videos'].includes(media.media_type) ? 3600 : 300);
    return NextResponse.redirect(signedUrl, {
      status: 302,
      headers: {
        'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return NextResponse.json({ error: 'دریافت تصویر از فضای رسانه ناموفق بود' }, { status: 503 });
  }
}
