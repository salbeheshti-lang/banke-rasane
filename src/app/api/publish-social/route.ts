import { NextRequest, NextResponse } from 'next/server';
import { gatePermission, getApiBaseForRequest, getConfiguredApiBase } from '@/lib/server-auth';

export const runtime = 'nodejs';

// Publishing is executed by the authenticated API service. This route is a
// narrow proxy: credentials, destination IDs, captions and media are never
// accepted from the browser. The API resolves the caller's saved credential
// and builds the post from immutable archive records.
export async function POST(request: NextRequest) {
  // Bot credentials and direct publishing are restricted to administrators.
  // Editors may export reports, but must never be able to submit or verify
  // a Bale/Telegram bot token through this endpoint.
  const gate = await gatePermission(request, 'manage_settings');
  if (!gate.ok) {
    return NextResponse.json({ ok: false, error: gate.status === 401 ? 'احراز هویت لازم است' : gate.status === 503 ? 'سرویس احراز هویت موقتاً در دسترس نیست؛ چند لحظه بعد دوباره تلاش کنید' : 'دسترسی غیرمجاز — مدیریت ربات انتشار فقط برای مدیران مجاز است' }, { status: gate.status });
  }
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

  // Session validity and publishing credentials both belong to the backend
  // that owns the session. An untrusted/stale client-selected origin is never
  // fetched; the route falls back to the configured backend instead of a
  // phantom 403 (the same policy the auth gate uses behind preview gateways).
  const apiBase = getApiBaseForRequest(request) || getConfiguredApiBase();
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
