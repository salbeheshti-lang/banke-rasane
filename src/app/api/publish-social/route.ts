import { NextRequest, NextResponse } from 'next/server';
import { getApiBaseForRequest } from '@/lib/server-auth';

export const runtime = 'nodejs';

// Publishing is executed by the authenticated API service. This route is a
// narrow proxy: credentials, destination IDs, captions and media are never
// accepted from the browser. The API resolves the caller's saved credential
// and builds the post from immutable archive records.
export async function POST(request: NextRequest) {
  const authorization = request.headers.get('Authorization') || '';
  if (!authorization.startsWith('Bearer ')) {
    return NextResponse.json({ ok: false, error: 'احراز هویت لازم است' }, { status: 401 });
  }

  let body: any;
  try {
    const raw = await request.text();
    if (raw.length > 8192) return NextResponse.json({ ok: false, error: 'درخواست بیش از حد بزرگ است' }, { status: 413 });
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false, error: 'درخواست نامعتبر است' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => !['platform', 'destination', 'showNums'].includes(key))) {
    return NextResponse.json({ ok: false, error: 'فقط پلتفرم، نوع مقصد و شناسه برنامه‌های آرشیو پذیرفته می‌شود' }, { status: 400 });
  }

  const platform = body.platform;
  const destination = body.destination;
  const showNums = body.showNums;
  if (!['telegram', 'bale'].includes(platform) ||
      !['official', 'personal'].includes(destination) ||
      !Array.isArray(showNums) || showNums.length < 1 || showNums.length > 10 ||
      showNums.some((value: unknown) => !Number.isSafeInteger(Number(value)) || Number(value) < 1)) {
    return NextResponse.json({ ok: false, error: 'پلتفرم، مقصد یا برنامه‌های انتخاب‌شده معتبر نیستند' }, { status: 400 });
  }

  const apiBase = getApiBaseForRequest(request);
  if (!apiBase) {
    return NextResponse.json({ ok: false, error: 'نشانی سرویس انتخاب‌شده مجاز نیست' }, { status: 403 });
  }
  try {
    const upstream = await fetch(apiBase.replace(/\/+$/, '') + '/api/social-bot/publish', {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ platform, destination, showNums }),
      cache: 'no-store',
      signal: AbortSignal.timeout(130_000),
    });
    const data = await upstream.json().catch(() => ({ ok: false, error: 'پاسخ نامعتبر از سرویس انتشار' }));
    return NextResponse.json(data, { status: upstream.status });
  } catch {
    return NextResponse.json({ ok: false, error: 'سرویس انتشار در دسترس نیست' }, { status: 502 });
  }
}
