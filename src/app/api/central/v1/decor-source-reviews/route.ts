import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function clean(value: unknown, max = 1200): string {
  return String(value ?? '').replace(/[\\u0000-\\u001f\\u007f]/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, max);
}

function validExternalHttpsUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
      || host === '0.0.0.0' || host === '::1' || /^127\\./.test(host)
      || /^10\\./.test(host) || /^192\\.168\\./.test(host)
      || /^172\\.(1[6-9]|2[0-9]|3[01])\\./.test(host)
      || host === '169.254.169.254' || host.endsWith('.internal')) return null;
    return url;
  } catch { return null; }
}

async function managerOnly(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return { db: null, user: null, response: NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 }) };
  const user = await authenticateCentralRequest(request);
  if (!user) return { db, user: null, response: NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 }) };
  if (user.role !== 'manager' && user.role !== 'admin') {
    return { db, user, response: NextResponse.json({ error: 'ثبت تصمیم منابع فقط برای مدیر و ادمین مجاز است.' }, { status: 403 }) };
  }
  return { db, user, response: null };
}

export async function GET(request: Request) {
  const { db, response } = await managerOnly(request);
  if (response) return response;
  const showName = clean(new URL(request.url).searchParams.get('showName'), 240);
  if (!showName) return NextResponse.json({ error: 'نام برنامه الزامی است.' }, { status: 400 });
  const result = await db!.prepare(`SELECT source_url AS sourceUrl, decision, reviewed_by_username AS reviewedBy,
      reviewed_at AS reviewedAt, source_title AS title, rejection_reason AS reason
    FROM decor_source_reviews WHERE show_name = ? ORDER BY reviewed_at DESC`)
    .bind(showName)
    .all();
  return NextResponse.json({ reviews: result.results || [] }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function POST(request: Request) {
  const { db, user, response } = await managerOnly(request);
  if (response) return response;
  const raw = await request.text();
  if (raw.length > 12_000) return NextResponse.json({ error: 'درخواست بیش از اندازه بزرگ است.' }, { status: 413 });
  let body: any;
  try { body = JSON.parse(raw || '{}'); } catch { return NextResponse.json({ error: 'بدنه درخواست معتبر نیست.' }, { status: 400 }); }
  const showName = clean(body.showName, 240);
  const title = clean(body.title, 260);
  const reason = clean(body.reason, 300);
  const domain = clean(body.domain, 255);
  const parsedUrl = validExternalHttpsUrl(clean(body.url, 1200));
  const decision = body.decision === 'approved_for_recheck' || body.decision === 'rejected' ? body.decision : '';
  if (showName.length < 2 || !parsedUrl || !decision) {
    return NextResponse.json({ error: 'نام برنامه، نشانی HTTPS عمومی و تصمیم معتبر الزامی است.' }, { status: 400 });
  }
  const now = Math.floor(Date.now() / 1000);
  await db!.prepare(`INSERT INTO decor_source_reviews
    (show_name, source_url, source_domain, source_title, rejection_reason, decision, reviewed_by_user_id, reviewed_by_username, reviewed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(show_name, source_url) DO UPDATE SET
      source_domain = excluded.source_domain,
      source_title = excluded.source_title,
      rejection_reason = excluded.rejection_reason,
      decision = excluded.decision,
      reviewed_by_user_id = excluded.reviewed_by_user_id,
      reviewed_by_username = excluded.reviewed_by_username,
      reviewed_at = excluded.reviewed_at`)
    .bind(showName, parsedUrl.href, domain || parsedUrl.hostname, title, reason, decision, user!.id, user!.username, now)
    .run();
  return NextResponse.json({ ok: true, decision, reviewedAt: now }, { headers: { 'Cache-Control': 'private, no-store' } });
}
