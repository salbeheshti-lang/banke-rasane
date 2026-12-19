import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ALLOWED_ASSETS = new Set(['ffmpeg-core.js', 'ffmpeg-core.wasm']);
const CDN_BASES = [
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd',
  'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd',
];

type Context = { params: Promise<{ asset: string }> };

export async function GET(_request: Request, context: Context) {
  const { asset } = await context.params;
  if (!ALLOWED_ASSETS.has(asset)) {
    return NextResponse.json({ error: 'فایل موتور پردازش ویدئو مجاز نیست' }, { status: 404 });
  }

  let lastStatus = 502;
  for (const base of CDN_BASES) {
    try {
      const response = await fetch(base + '/' + asset, {
        method: 'GET',
        headers: { Accept: asset.endsWith('.wasm') ? 'application/wasm,*/*;q=0.8' : 'text/javascript,*/*;q=0.8' },
        cache: 'force-cache',
        signal: AbortSignal.timeout(45000),
      });
      if (!response.ok || !response.body) {
        lastStatus = response.status || 502;
        await response.body?.cancel().catch(() => {});
        continue;
      }
      return new Response(response.body, {
        status: 200,
        headers: {
          'Content-Type': asset.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      lastStatus = 502;
    }
  }

  return NextResponse.json({
    error: 'دریافت موتور پردازش ویدئو از سرور ناموفق بود',
    code: 'FFMPEG_CORE_UNAVAILABLE',
  }, { status: lastStatus });
}
