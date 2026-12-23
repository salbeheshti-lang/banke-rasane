import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { fetchImageOnEdge } from '@/lib/edge-image-fetch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function configuredProxyKey(): string {
  try {
    const env = getCloudflareContext().env as { IMAGE_FETCH_PROXY_KEY?: string };
    const value = String(env?.IMAGE_FETCH_PROXY_KEY || '').trim();
    if (value) return value;
  } catch { /* local Node runtime */ }
  return String(process.env.IMAGE_FETCH_PROXY_KEY || '').trim();
}

function constantTimeEqual(left: string, right: string): boolean {
  if (!left || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

export async function POST(request: Request) {
  const expectedKey = configuredProxyKey();
  const suppliedKey = String(request.headers.get('x-image-fetch-key') || '');
  if (!expectedKey || !constantTimeEqual(suppliedKey, expectedKey)) {
    return NextResponse.json({ error: 'دسترسی به درگاه دریافت تصویر مجاز نیست' }, { status: 401 });
  }

  let body: { url?: unknown };
  try {
    body = await request.json() as { url?: unknown };
  } catch {
    return NextResponse.json({ error: 'درخواست دریافت تصویر معتبر نیست' }, { status: 400 });
  }
  if (typeof body?.url !== 'string' || !body.url.trim()) {
    return NextResponse.json({ error: 'لینک تصویر الزامی است' }, { status: 400 });
  }

  try {
    const result = await fetchImageOnEdge(body.url);
    return new Response(result.buffer, {
      status: 200,
      headers: {
        'Content-Type': result.mime,
        'X-Image-Mime': result.mime,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    const status = Number((error as { statusCode?: number })?.statusCode) || 502;
    const message = error instanceof Error ? error.message : 'دریافت تصویر ناموفق بود';
    return NextResponse.json({ error: message }, { status: status >= 400 && status <= 599 ? status : 502 });
  }
}
