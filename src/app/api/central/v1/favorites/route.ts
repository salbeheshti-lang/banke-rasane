import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const jsonError = (error: string, status: number) => NextResponse.json({ error }, {
  status,
  headers: { 'Cache-Control': 'no-store, private' },
});

export async function GET(request: Request) {
  try {
    const db = await getCentralDatabase();
    if (!db) return jsonError('Central D1 database is not configured', 503);
    const user = await authenticateCentralRequest(request);
    if (!user) return jsonError('Unauthorized', 401);

    try {
      const result = await db.prepare(
        'SELECT show_num FROM user_favorites WHERE user_id = ? ORDER BY created_at DESC, show_num DESC',
      ).bind(user.id).all<{ show_num: number }>();
      return NextResponse.json({
        favorites: (result.results || []).map((row) => Number(row.show_num)).filter((num) => Number.isSafeInteger(num) && num > 0),
      }, { headers: { 'Cache-Control': 'no-store, private' } });
    } catch (error) {
      console.error('[central-d1] list user favorites failed', error);
      return jsonError('دریافت برنامه‌های ذخیره‌شده ناموفق بود', 503);
    }
  } catch (error) {
    console.error('[central-d1] list favorites request failed', error);
    return NextResponse.json({ error: 'دریافت برنامه‌های ذخیره‌شده موقتاً در دسترس نیست؛ لطفاً کمی بعد دوباره تلاش کنید.', code: 'CENTRAL_FAVORITES_UNAVAILABLE' }, { status: 503, headers: { 'Cache-Control': 'no-store, private' } });
  }

}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return jsonError('اطلاعات برنامه نامعتبر است', 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonError('اطلاعات برنامه نامعتبر است', 400);
  }

  const showNum = Number(body.showNum);
  if (!Number.isSafeInteger(showNum) || showNum < 1) return jsonError('شماره برنامه نامعتبر است', 400);

  try {
    const show = await db.prepare('SELECT num FROM shows WHERE num = ? LIMIT 1')
      .bind(showNum).first<{ num: number }>();
    if (!show) return jsonError('برنامه پیدا نشد', 404);
    await db.prepare(
      'INSERT OR IGNORE INTO user_favorites (user_id, show_num, created_at) VALUES (?, ?, ?)',
    ).bind(user.id, showNum, Math.floor(Date.now() / 1000)).run();
    return NextResponse.json({ success: true, showNum }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    console.error('[central-d1] save user favorite failed', error);
    return jsonError('ذخیره برنامه ناموفق بود', 503);
  }
}

export async function DELETE(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);

  const showNum = Number(new URL(request.url).searchParams.get('showNum'));
  if (!Number.isSafeInteger(showNum) || showNum < 1) return jsonError('شماره برنامه نامعتبر است', 400);

  try {
    await db.prepare('DELETE FROM user_favorites WHERE user_id = ? AND show_num = ?')
      .bind(user.id, showNum).run();
    return NextResponse.json({ success: true, showNum }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    console.error('[central-d1] remove user favorite failed', error);
    return jsonError('حذف برنامه از فهرست ذخیره‌شده ناموفق بود', 503);
  }
}
