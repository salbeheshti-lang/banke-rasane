import sharp from 'sharp';

const MAX_SOURCE_BYTES = 25 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 40_000_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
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
  'image/jp2', 'image/jpx', 'image/jxl', 'image/x-icon', 'image/vnd.microsoft.icon', 'application/octet-stream', 'binary/octet-stream',
]);

function isAllowedImageUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
    if (!ALLOWED_IMAGE_HOSTS.has(url.hostname.toLowerCase())) return null;
    return url;
  } catch {
    return null;
  }
}

function decodeHtml(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function pushCandidate(list, candidate) {
  if (candidate && !list.some((u) => u.href === candidate.href)) list.push(candidate);
}

/**
 * Resolve a page URL to ORDERED candidate image URLs. The caller downloads
 * candidates in order and uses the first one that actually serves a valid
 * image — metadata APIs (OMDb in particular) regularly keep poster URLs for
 * artwork that was later deleted from the CDN, so a single resolved URL is
 * not enough.
 */
async function resolvePageImageCandidates(pageUrl, fetchImpl) {
  const host = pageUrl.hostname.toLowerCase();
  const candidates = [];
  if (host === 'commons.wikimedia.org') {
    let fileTitle = '';
    if (pageUrl.pathname.startsWith('/wiki/')) {
      try {
        fileTitle = decodeURIComponent(pageUrl.pathname.slice('/wiki/'.length).split('/')[0]).replace(/_/g, ' ');
      } catch {
        return candidates;
      }
    } else {
      fileTitle = pageUrl.searchParams.get('title') || '';
    }
    if (!/^File:/i.test(fileTitle.trim())) return candidates;
    const apiUrl = new URL('https://commons.wikimedia.org/w/api.php');
    apiUrl.search = new URLSearchParams({
      action: 'query', format: 'json', prop: 'imageinfo', iiprop: 'url',
      iiurlwidth: '1600', titles: fileTitle.trim(),
    }).toString();
    const response = await fetchImpl(apiUrl.href, {
      headers: { 'User-Agent': 'BankResaneh/2.0 (image import)', Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return candidates;
    // A 200 with a non-JSON body (proxy error page, HTML challenge) must not
    // abort the whole import — skip this API's candidates and fall through.
    try {
      const data = await response.json();
      const page = Object.values(data?.query?.pages || {})[0];
      const info = page?.imageinfo?.[0];
      pushCandidate(candidates, typeof info?.thumburl === 'string' ? isAllowedImageUrl(info.thumburl) : null);
      pushCandidate(candidates, typeof info?.url === 'string' ? isAllowedImageUrl(info.url) : null);
    } catch {
      // Malformed commons API JSON — fall through.
    }
    return candidates;
  }
  if (host === 'wikipedia.org' || host.endsWith('.wikipedia.org')) {
    const firstLabel = host.split('.')[0];
    const lang = host === 'wikipedia.org' || firstLabel === 'www' || firstLabel === 'm' ? 'en' : firstLabel;
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(lang)) return candidates;
    let title = '';
    if (pageUrl.pathname.startsWith('/wiki/')) {
      try {
        title = decodeURIComponent(pageUrl.pathname.slice('/wiki/'.length).split('/')[0]).replace(/_/g, ' ');
      } catch {
        return candidates;
      }
    } else {
      title = pageUrl.searchParams.get('title') || pageUrl.searchParams.get('search') || '';
    }
    if (!title.trim()) return candidates;
    const summaryUrl = 'https://' + lang + '.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title.trim());
    const response = await fetchImpl(summaryUrl, {
      headers: { 'User-Agent': 'BankResaneh/2.0 (image import)', Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    if (response.ok) {
      // Malformed summary JSON must not abort the import — the pageimages
      // fallback below still gets a chance to resolve the article image.
      try {
        const data = await response.json();
        pushCandidate(candidates, typeof data?.originalimage?.source === 'string' ? isAllowedImageUrl(data.originalimage.source) : null);
        pushCandidate(candidates, typeof data?.thumbnail?.source === 'string' ? isAllowedImageUrl(data.thumbnail.source) : null);
      } catch {
        // Malformed REST summary JSON — fall through to pageimages.
      }
    }
    // Some articles have a page image but the REST summary omits it — ask
    // MediaWiki's pageimages API before reporting that no image exists.
    const pageImagesUrl = new URL('https://' + lang + '.wikipedia.org/w/api.php');
    pageImagesUrl.search = new URLSearchParams({
      action: 'query', format: 'json', prop: 'pageimages',
      piprop: 'original|thumbnail', pithumbsize: '1600', redirects: '1',
      titles: title.trim(),
    }).toString();
    const pageImagesResponse = await fetchImpl(pageImagesUrl.href, {
      headers: { 'User-Agent': 'BankResaneh/2.0 (image import)', Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    if (pageImagesResponse.ok) {
      // Same guard: a non-JSON 200 from the pageimages API must not abort
      // the import when the REST summary already produced a valid candidate.
      try {
        const data = await pageImagesResponse.json();
        const page = Object.values(data?.query?.pages || {})[0];
        pushCandidate(candidates, typeof page?.original?.source === 'string' ? isAllowedImageUrl(page.original.source) : null);
        pushCandidate(candidates, typeof page?.thumbnail?.source === 'string' ? isAllowedImageUrl(page.thumbnail.source) : null);
      } catch {
        // Malformed pageimages JSON — fall through.
      }
    }
    return candidates;
  }

  if (host === 'imdb.com' || host === 'www.imdb.com' || host === 'm.imdb.com') {
    const match = pageUrl.pathname.match(/(?:^|\/)title\/(tt\d+)/i) || pageUrl.pathname.match(/(tt\d+)/i);
    if (!match) return candidates;
    // IMDb pages are behind Cloudflare/AWS WAF bot protection — datacenter
    // IPs get a 202 challenge page instead of HTML. Collect OMDb AND IMDb's
    // suggestion API (not WAF-protected) as separate candidates: OMDb's
    // poster URL may 404 (deleted artwork) while the suggestion entry still
    // serves bytes.
    const omdbKey = (typeof process !== 'undefined' && process.env?.OMDB_API_KEY) || 'thewdb';
    const omdbResponse = await fetchImpl(
      'https://www.omdbapi.com/?i=' + encodeURIComponent(match[1]) + '&apikey=' + encodeURIComponent(omdbKey),
      { headers: { 'User-Agent': 'BankResaneh/2.0 (image import)', Accept: 'application/json' }, signal: AbortSignal.timeout(12_000) },
    );
    if (omdbResponse && omdbResponse.ok) {
      try {
        const data = await omdbResponse.json();
        const poster = typeof data?.Poster === 'string' ? data.Poster : '';
        if (poster && /^https:\/\//i.test(poster) && poster !== 'N/A') {
          pushCandidate(candidates, isAllowedImageUrl(poster));
        }
      } catch {
        // Malformed OMDb JSON — fall through.
      }
    }
    // Fallback: IMDb suggestion API (the imdb.com search-box backend).
    try {
      const suggestResponse = await fetchImpl(
        'https://v2.sg.media-imdb.com/suggestion/t/' + encodeURIComponent(match[1]) + '.json',
        { headers: { 'User-Agent': 'BankResaneh/2.0 (image import)', Accept: 'application/json' }, signal: AbortSignal.timeout(12_000) },
      );
      if (suggestResponse && suggestResponse.ok) {
        const data = await suggestResponse.json();
        const entry = Array.isArray(data?.d) ? data.d.find(item => item?.id === match[1]) : null;
        const imageUrl = typeof entry?.i?.imageUrl === 'string' ? entry.i.imageUrl : '';
        if (imageUrl && /^https:\/\//i.test(imageUrl)) {
          pushCandidate(candidates, isAllowedImageUrl(imageUrl));
        }
      }
    } catch {
      // Suggestion API unavailable — fall through.
    }
    return candidates;
  }
  return candidates;
}

export async function optimizeImageBuffer(source) {
  const bytes = Buffer.isBuffer(source) ? source : Buffer.from(source);
  if (!bytes.length || bytes.length > MAX_SOURCE_BYTES) throw new Error('Image source exceeds the 25 MiB limit.');
  const metadata = await sharp(bytes, { limitInputPixels: MAX_SOURCE_PIXELS, failOn: 'error' }).metadata();
  if (metadata.format === 'svg') {
    const svg = bytes.toString('utf8');
    if (/<script\b|<foreignObject\b|<!DOCTYPE|<!ENTITY|(?:href|xlink:href)\s*=\s*["'](?:https?:|file:|\/\/)|url\(\s*["']?(?:https?:|file:|\/\/)/i.test(svg)) {
      throw new Error('SVG contains external or executable content.');
    }
  }
  const supportedFormats = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'tiff', 'bmp', 'svg', 'heif', 'jp2', 'jxl', 'magick']);
  if (!metadata.format || !supportedFormats.has(metadata.format)) throw new Error('Unsupported image format.');
  const output = await sharp(bytes, { limitInputPixels: MAX_SOURCE_PIXELS, failOn: 'error' })
    .rotate()
    .resize(1200, 1800, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer();
  if (output.length > MAX_OUTPUT_BYTES) throw new Error('Optimized image exceeds the 2 MiB output limit.');
  return output;
}

async function readLimitedBody(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) {
      const error = new Error('Image source exceeds the byte limit.');
      error.code = 'IMAGE_TOO_LARGE';
      throw error;
    }
    return bytes;
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        const error = new Error('Image source exceeds the byte limit.');
        error.code = 'IMAGE_TOO_LARGE';
        throw error;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

function failure(status, error) {
  return { status, body: { error } };
}

export async function importImageFromUrl(rawUrl, fetchImpl = fetch) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return failure(400, 'لینک تصویر الزامی است');
  const direct = isAllowedImageUrl(rawUrl.trim());
  let candidates;
  if (direct) {
    candidates = [direct];
  } else {
    let pageUrl;
    try {
      pageUrl = new URL(rawUrl.trim());
    } catch {
      return failure(400, 'لینک تصویر یا صفحهٔ ویکی‌پدیا/IMDb معتبر نیست');
    }
    if (pageUrl.protocol !== 'https:' || pageUrl.username || pageUrl.password || (pageUrl.port && pageUrl.port !== '443')) {
      return failure(400, 'فقط لینک HTTPS معتبر پذیرفته می‌شود');
    }
    const host = pageUrl.hostname.toLowerCase();
    const isWikipediaPage = host === 'wikipedia.org' || host.endsWith('.wikipedia.org');
    const isCommonsPage = host === 'commons.wikimedia.org';
    const isImdbPage = host === 'imdb.com' || host === 'www.imdb.com' || host === 'm.imdb.com';
    if (!isWikipediaPage && !isCommonsPage && !isImdbPage) {
      return failure(400, 'دامنهٔ این لینک برای دریافت امن تصویر پشتیبانی نمی‌شود؛ صفحهٔ ویکی‌پدیا، ویکی‌مدیا یا IMDb را وارد کنید');
    }
    try {
      candidates = await resolvePageImageCandidates(pageUrl, fetchImpl);
    } catch (error) {
      return failure(502, 'استخراج تصویر از صفحهٔ ویکی‌پدیا، ویکی‌مدیا یا IMDb ناموفق بود؛ صفحه را بررسی کنید و دوباره تلاش کنید');
    }
    if (!candidates.length) {
      return failure(404, 'از این صفحه تصویر قابل دریافت پیدا نشد؛ لینک صفحهٔ دقیق فایل یا لینک مستقیم تصویر را وارد کنید.');
    }
  }

  // Try candidates in order and keep the first one that actually serves a
  // valid image. A stale resolved URL (deleted CDN artwork) must not abort
  // the whole import when a lower-priority candidate still works.
  let lastFailure = null;
  for (const candidate of candidates) {
    const result = await importFromCandidate(candidate, fetchImpl);
    if (result.status === 200) return result;
    lastFailure = result;
  }
  return lastFailure || failure(502, 'دریافت تصویر از منبع ناموفق بود');
}

async function importFromCandidate(target, fetchImpl) {
  let response = null;
  try {
    for (let redirectCount = 0; redirectCount <= 3; redirectCount++) {
      response = await fetchImpl(target.href, {
        headers: {
          'User-Agent': 'BankResaneh/2.0 (image import)',
          Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/tiff,image/bmp,image/svg+xml,image/heic,image/heif,image/jp2,image/jpx,image/jxl,image/x-icon,application/octet-stream',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || redirectCount === 3) return failure(502, 'مسیر انتقال لینک تصویر معتبر نیست');
        const redirected = isAllowedImageUrl(new URL(location, target).href);
        if (!redirected) return failure(400, 'مسیر انتقال تصویر به دامنهٔ تأییدنشده انجام می‌شود');
        await response.body?.cancel();
        target = redirected;
        continue;
      }
      break;
    }

    if (!response?.ok) return failure(502, 'دریافت تصویر از منبع ناموفق بود');
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!SUPPORTED_IMAGE_MIME_TYPES.has(mime)) return failure(415, 'لینک واردشده به فایل تصویر پشتیبانی‌شده اشاره نمی‌کند');
    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > MAX_SOURCE_BYTES) {
      await response.body?.cancel();
      return failure(413, 'حجم تصویر اولیه بیشتر از ۲۵ مگابایت است');
    }
    let source;
    try {
      source = await readLimitedBody(response, MAX_SOURCE_BYTES);
    } catch (error) {
      if (error?.code === 'IMAGE_TOO_LARGE') return failure(413, 'حجم تصویر نامعتبر یا بیشتر از ۲۵ مگابایت است');
      throw error;
    }
    if (!source.length) return failure(415, 'فایل تصویر خالی است');

    let output;
    try {
      output = await optimizeImageBuffer(source);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('2 MiB')) return failure(413, 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است');
      return failure(415, 'فایل دریافت‌شده تصویر معتبر یا قابل پردازش نیست');
    }
    return {
      status: 200,
      body: {
        dataUrl: 'data:image/webp;base64,' + output.toString('base64'),
        size: output.length,
        source: target.hostname,
      },
    };
  } catch (error) {
    return failure(502, error?.name === 'TimeoutError' ? 'دریافت تصویر بیش از حد طول کشید' : 'خطا در دریافت و پردازش تصویر');
  }
}
