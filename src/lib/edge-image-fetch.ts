// Edge-side image resolution + fetch for the /api/import-image route.
//
// WHY THIS EXISTS: The API service (on Render) fetches program images from
// Wikimedia / Amazon CDNs using datacenter egress IPs that those CDNs
// rate-limit (403 "Too Many Reqs"). By resolving and downloading the image
// bytes here — on the Cloudflare Worker edge (or the Electron host) — we use
// residential/edge IPs that are not rate-limited, then forward only the raw
// bytes to the API service for Sharp optimization. Sharp (native binding)
// stays on the API host; the network fetch moves to the edge.
//
// This mirrors the allow-list and page-URL resolution in
// mini-services/api-service/image-import.mjs so the two stay consistent.

const MAX_SOURCE_BYTES = 25 * 1024 * 1024; // 25 MiB

const ALLOWED_IMAGE_HOSTS = new Set([
  'm.media-amazon.com',
  'images-na.ssl-images-amazon.com',
  'upload.wikimedia.org',
  'thumb.wikimedia.org',
  'images.unsplash.com',
  'i.imgur.com',
  'cdn.pixabay.com',
  'images.pexels.com',
  'image.tmdb.org',
  'media.themoviedb.org',
  'static.wikia.nocookie.net',
  'ichef.bbci.co.uk',
  'media.cnn.com',
  'cdn.cnn.com',
]);

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/x-png', 'image/webp', 'image/gif', 'image/avif',
  'image/tiff', 'image/x-tiff', 'image/bmp', 'image/x-ms-bmp', 'image/svg+xml', 'image/heic', 'image/heif',
  'image/jp2', 'image/jpx', 'image/jxl', 'image/x-icon', 'image/vnd.microsoft.icon',
  'application/octet-stream', 'binary/octet-stream',
]);

const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';

function isAllowedImageUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
    if (!ALLOWED_IMAGE_HOSTS.has(url.hostname.toLowerCase())) return null;
    return url;
  } catch {
    return null;
  }
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

async function fetchRetry(url: string, opts: RequestInit = {}, retries = 1): Promise<Response | null> {
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(url, { ...opts, signal: opts.signal || AbortSignal.timeout(12_000) });
      if (r.ok) return r;
      if (r.status === 429) { await new Promise(x => setTimeout(x, 2500 * (i + 1))); continue; }
    } catch {
      if (i === retries) return null;
      await new Promise(x => setTimeout(x, 1200));
    }
  }
  return null;
}

/** Resolve a Wikipedia / Wikimedia Commons / IMDb page URL to a direct image URL. */
async function resolvePageImageUrl(pageUrl: URL): Promise<URL | null> {
  const host = pageUrl.hostname.toLowerCase();

  if (host === 'commons.wikimedia.org') {
    let fileTitle = '';
    if (pageUrl.pathname.startsWith('/wiki/')) {
      try { fileTitle = decodeURIComponent(pageUrl.pathname.slice('/wiki/'.length).split('/')[0]).replace(/_/g, ' '); }
      catch { return null; }
    } else {
      fileTitle = pageUrl.searchParams.get('title') || '';
    }
    if (!/^File:/i.test(fileTitle.trim())) return null;
    const apiUrl = new URL('https://commons.wikimedia.org/w/api.php');
    apiUrl.search = new URLSearchParams({
      action: 'query', format: 'json', prop: 'imageinfo', iiprop: 'url',
      iiurlwidth: '1600', titles: fileTitle.trim(),
    }).toString();
    const response = await fetchRetry(apiUrl.href, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (!response) return null;
    const data = await response.json();
    const page = Object.values((data as any)?.query?.pages || {})[0] as any;
    const candidate = page?.imageinfo?.[0]?.thumburl || page?.imageinfo?.[0]?.url;
    return typeof candidate === 'string' ? isAllowedImageUrl(candidate) : null;
  }

  if (host === 'wikipedia.org' || host.endsWith('.wikipedia.org')) {
    const firstLabel = host.split('.')[0];
    const lang = host === 'wikipedia.org' || firstLabel === 'www' || firstLabel === 'm' ? 'en' : firstLabel;
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(lang)) return null;
    let title = '';
    if (pageUrl.pathname.startsWith('/wiki/')) {
      try { title = decodeURIComponent(pageUrl.pathname.slice('/wiki/'.length).split('/')[0]).replace(/_/g, ' '); }
      catch { return null; }
    } else {
      title = pageUrl.searchParams.get('title') || pageUrl.searchParams.get('search') || '';
    }
    if (!title.trim()) return null;
    const summaryUrl = 'https://' + lang + '.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title.trim());
    const response = await fetchRetry(summaryUrl, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (!response) return null;
    const data = await response.json();
    const candidate = (data as any)?.originalimage?.source || (data as any)?.thumbnail?.source;
    return typeof candidate === 'string' ? isAllowedImageUrl(candidate) : null;
  }

  if (host === 'imdb.com' || host === 'www.imdb.com' || host === 'm.imdb.com') {
    const match = pageUrl.pathname.match(/(?:^|\/)title\/(tt\d+)/i) || pageUrl.pathname.match(/(tt\d+)/i);
    if (!match) return null;
    // IMDb pages are behind Cloudflare/AWS WAF bot protection — datacenter
    // IPs get a 202 challenge page instead of real HTML, so meta-tag
    // scraping fails. Try the OMDb API first, then IMDb's own suggestion
    // API (used by the imdb.com search box, NOT WAF-protected) which
    // returns the primary artwork for any title — including titles for
    // which OMDb has no poster (e.g. tt1083863 "Baisden After Dark").
    const omdbKey = (typeof process !== 'undefined' && process.env?.OMDB_API_KEY) || 'thewdb';
    const omdbResponse = await fetchRetry(
      'https://www.omdbapi.com/?i=' + encodeURIComponent(match[1]) + '&apikey=' + encodeURIComponent(omdbKey),
      { headers: { 'User-Agent': UA, Accept: 'application/json' } },
      2,
    );
    if (omdbResponse) {
      try {
        const data: any = await omdbResponse.json();
        const poster = typeof data?.Poster === 'string' ? data.Poster : '';
        if (poster && /^https:\/\//i.test(poster) && poster !== 'N/A') {
          const image = isAllowedImageUrl(poster);
          if (image) return image;
        }
      } catch {
        // Malformed OMDb JSON — fall through.
      }
    }
    // Fallback: IMDb suggestion API. Path shape:
    //   https://v2.sg.media-imdb.com/suggestion/<t>/<ttID>.json
    const suggestResponse = await fetchRetry(
      'https://v2.sg.media-imdb.com/suggestion/t/' + encodeURIComponent(match[1]) + '.json',
      { headers: { 'User-Agent': UA, Accept: 'application/json' } },
      2,
    );
    if (suggestResponse) {
      try {
        const data: any = await suggestResponse.json();
        const entry = Array.isArray(data?.d)
          ? data.d.find((item: any) => item?.id === match[1])
          : null;
        const imageUrl = typeof entry?.i?.imageUrl === 'string' ? entry.i.imageUrl : '';
        if (imageUrl && /^https:\/\//i.test(imageUrl)) {
          const image = isAllowedImageUrl(imageUrl);
          if (image) return image;
        }
      } catch {
        // Malformed suggestion JSON — fall through.
      }
    }
  }

  return null;
}

export interface EdgeImageResult {
  buffer: ArrayBuffer;
  mime: string;
  sourceHost: string;
}

/**
 * Resolve and download an image on the edge. Accepts either a direct image
 * URL (on an allow-listed CDN host) or a Wikipedia / Wikimedia Commons / IMDb
 * page URL. Returns the raw image bytes + MIME type. Throws a tagged Error on
 * failure (caller maps to the appropriate HTTP status).
 */
export async function fetchImageOnEdge(rawUrl: string): Promise<EdgeImageResult> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw Object.assign(new Error('لینک تصویر الزامی است'), { statusCode: 400 });
  }

  let target = isAllowedImageUrl(rawUrl.trim());
  if (!target) {
    let pageUrl: URL;
    try { pageUrl = new URL(rawUrl.trim()); }
    catch { throw Object.assign(new Error('لینک تصویر یا صفحهٔ ویکی‌پدیا/IMDb معتبر نیست'), { statusCode: 400 }); }

    if (pageUrl.protocol !== 'https:' || pageUrl.username || pageUrl.password || (pageUrl.port && pageUrl.port !== '443')) {
      throw Object.assign(new Error('فقط لینک HTTPS معتبر پذیرفته می‌شود'), { statusCode: 400 });
    }
    const host = pageUrl.hostname.toLowerCase();
    const isWikipediaPage = host === 'wikipedia.org' || host.endsWith('.wikipedia.org');
    const isCommonsPage = host === 'commons.wikimedia.org';
    const isImdbPage = host === 'imdb.com' || host === 'www.imdb.com' || host === 'm.imdb.com';
    if (!isWikipediaPage && !isCommonsPage && !isImdbPage) {
      throw Object.assign(new Error('دامنهٔ این لینک برای دریافت امن تصویر پشتیبانی نمی‌شود؛ صفحهٔ ویکی‌پدیا، ویکی‌مدیا یا IMDb را وارد کنید'), { statusCode: 400 });
    }
    try {
      target = await resolvePageImageUrl(pageUrl);
    } catch {
      throw Object.assign(new Error('استخراج تصویر از صفحهٔ ویکی‌پدیا، ویکی‌مدیا یا IMDb ناموفق بود؛ صفحه را بررسی کنید و دوباره تلاش کنید'), { statusCode: 502 });
    }
    if (!target) {
      throw Object.assign(new Error('از این صفحه تصویر قابل دریافت پیدا نشد؛ لینک صفحهٔ دقیق فایل یا لینک مستقیم تصویر را وارد کنید.'), { statusCode: 404 });
    }
  }

  // Download the image bytes on the edge, following redirects (Wikimedia
  // thumbnail URLs sometimes redirect). Each redirect must land on an
  // allow-listed host.
  let response: Response | null = null;
  let current = target;
  for (let redirectCount = 0; redirectCount <= 3; redirectCount++) {
    response = await fetch(current.href, {
      headers: {
        'User-Agent': UA,
        Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/tiff,image/bmp,image/svg+xml,image/heic,image/heif,image/jp2,image/jpx,image/jxl,image/x-icon,application/octet-stream',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || redirectCount === 3) {
        throw Object.assign(new Error('مسیر انتقال لینک تصویر معتبر نیست'), { statusCode: 502 });
      }
      const redirected = isAllowedImageUrl(new URL(location, current).href);
      if (!redirected) {
        throw Object.assign(new Error('مسیر انتقال تصویر به دامنهٔ تأییدنشده انجام می‌شود'), { statusCode: 400 });
      }
      await response.body?.cancel();
      current = redirected;
      continue;
    }
    break;
  }

  if (!response || !response.ok) {
    throw Object.assign(new Error('دریافت تصویر از منبع ناموفق بود'), { statusCode: 502 });
  }
  const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!SUPPORTED_IMAGE_MIME_TYPES.has(mime)) {
    throw Object.assign(new Error('لینک واردشده به فایل تصویر پشتیبانی‌شده اشاره نمی‌کند'), { statusCode: 415 });
  }
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > MAX_SOURCE_BYTES) {
    await response.body?.cancel();
    throw Object.assign(new Error('حجم تصویر اولیه بیشتر از ۲۵ مگابایت است'), { statusCode: 413 });
  }
  // Read the body with a hard cap so a hostile server can't stream forever.
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_SOURCE_BYTES) {
      throw Object.assign(new Error('حجم تصویر نامعتبر یا بیشتر از ۲۵ مگابایت است'), { statusCode: 413 });
    }
    return { buffer: bytes, mime, sourceHost: current.hostname };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SOURCE_BYTES) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error('حجم تصویر نامعتبر یا بیشتر از ۲۵ مگابایت است'), { statusCode: 413 });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return { buffer: merged.buffer, mime, sourceHost: current.hostname };
}
