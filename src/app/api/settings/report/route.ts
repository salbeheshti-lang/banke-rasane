import { NextRequest, NextResponse } from 'next/server';
import { getSameOriginApiHeaders, getSameOriginApiUrl } from '@/lib/server-auth';

export const runtime = 'nodejs';

async function forward(request: NextRequest, method: 'GET' | 'POST') {
  const apiHeaders = getSameOriginApiHeaders(request);
  if (!apiHeaders.has('Authorization')) return NextResponse.json({ ok: false, error: 'احراز هویت لازم است' }, { status: 401 });

  try {
    const body = method === 'POST' ? JSON.stringify(await request.json()) : undefined;
    const headers = new Headers(apiHeaders);
    if (body) headers.set('Content-Type', 'application/json');
    const response = await fetch(getSameOriginApiUrl(request, 'settings/report'), {
      method,
      headers,
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    const payload = await response.text();
    return new NextResponse(payload, {
      status: response.status,
      headers: {
        'Content-Type': response.headers.get('Content-Type') || 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    return NextResponse.json({ ok: false, error: 'ارتباط با سرور انتخاب‌شده برقرار نشد' }, { status: 502 });
  }
}

export async function GET(request: NextRequest) {
  return forward(request, 'GET');
}

export async function POST(request: NextRequest) {
  return forward(request, 'POST');
}
