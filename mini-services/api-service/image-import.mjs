import sharp from 'sharp';
import { Buffer } from 'node:buffer';

// Mirrors src/lib/edge-image-fetch.ts: accept ANY HTTPS image URL (with SSRF
// guard), resolve Wikipedia / Wikimedia Commons / IMDb page URLs, and fall
// back to og:image scraping for any other public page URL. The edge Worker
// normally downloads bytes and forwards them as multipart; this JSON-{url}
// path is used by direct callers (e.g. the Electron desktop app).
//
// Candidate resilience: every resolver returns an ORDERED candidate list and
// the importer tries each in turn — metadata APIs (OMDb in particular)
// regularly keep poster URLs for artwork that was later deleted from the
// CDN, so a single resolved URL is not enough.

const MAX_SOURCE_BYTES = 50 * 1024 * 1024; // 50 MiB
const MAX_SOURCE_PIXELS = 60_000_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024; // 4 MiB — raised from 2 so large posters survive

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/x-png', 'image/webp', 'image/gif', 'image/avif',
  'image/tiff', 'image/x-tiff', 'image/bmp', 'image/x-ms-bmp', 'image/svg+xml', 'image/heic', 'image/heif',
  'image/jp2', 'image/jpx', 'image/jxl', 'image/x-icon', 'image/vnd.microsoft.icon', 'application/octet-stream', 'binary/octet-stream',
]);

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept:
    'image/avif,image/webp,image/png,image/jpeg,image/gif,image/tiff,image/bmp,image/svg+xml,image/heic,image/heif,image/jp2,image/jpx,image/jxl,image/x-icon,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,fa;q=0.8',
  'Sec-Fetch-Dest': 'image',
  'Sec-Fetch-Mode': 'no-cors',
  'Sec-Fetch-Site': 'cross-site',
};

function isPrivateOrReservedHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === 'metadata.google.internal' || h === 'metadata') return true;
  if (h === '169.254.169.254') return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  if (h === '::1' || h === '::' || h.startsWith('fe80') || h.startsWith('fc') || h.startsWith('fd')) return true;
  if (h.startsWith('[') && h.endsWith(']')) {
    const inner = h.slice(1, -1);
    if (inner === '::1' || inner === '::' || inner.startsWith('fe80') || inner.startsWith('fc') || inner.startsWith('fd')) return true;
  }
  return false;
}

function isAcceptableImageUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    if (url.port && url.port !== '443') return null;
    if (isPrivateOrReservedHost(url.hostname)) return null;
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

async function fetchRetry(url, opts = {}, retries = 1, fetchImpl = fetch) {
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetchImpl(url, { ...opts, signal: opts.signal || AbortSignal.timeout(15_000) });
      if (r.ok) return r;
      if (r.status === 429 || r.status === 503) {
        await new Promise((x) => setTimeout(x, 2500 * (i + 1)));
        continue;
      }
      return null;
    } catch {
      if (i === retries) return null;
      await new Promise((x) => setTimeout(x, 1200));
    }
  }
  return null;
}

function isWikiHost(host) {
  return host === 'wikipedia.org' || host.endsWith('.wikipedia.org') || host === 'commons.wikimedia.org';
}
function isImdbHost(host) {
  return host === 'imdb.com' || host === 'www.imdb.com' || host === 'm.imdb.com';
}

function isKnownPageUrl(pageUrl) {
  const host = pageUrl.hostname.toLowerCase();
  if (isWikiHost(host)) {
    return pageUrl.pathname.startsWith('/wiki/') || pageUrl.searchParams.has('title') || pageUrl.searchParams.has('search');
  }
  return isImdbHost(host) && /(?:^|\/)title\/(tt\d+)/i.test(pageUrl.pathname);
}

function extractPageOgImage(html, pageUrl) {
  const candidates = [
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
    /<meta[^>]+name=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i,
    /<meta[^>]+property=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
    /<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i,
  ];
  for (const pattern of candidates) {
    const match = html.match(pattern);
    if (!match?.[1]) continue;
    const raw = decodeHtml(match[1].replace(/\\u0026/g, '&'));
    let resolved;
    try { resolved = new URL(raw, pageUrl); } catch { continue; }
    const image = isAcceptableImageUrl(resolved.href);
    if (image) return image;
  }
  return null;
}

async function scrapePageOgImage(pageUrl, fetchImpl) {
  const response = await fetchRetry(pageUrl.href, {
    headers: { ...BROWSER_HEADERS, Accept: 'text/html,application/xhtml+xml' },
  }, 1, fetchImpl);
  if (!response) return null;
  try {
    const html = (await readLimitedBody(response, 2 * 1024 * 1024)).toString('utf8');
    return extractPageOgImage(html, pageUrl);
  } catch {
    return null;
  }
}

/**
 * Resolve a known page URL (Wikipedia / Commons / IMDb) to an ORDERED list
 * of candidate image URLs. The caller downloads candidates in order and
 * uses the first one that actually serves a valid image — metadata APIs
 * (OMDb in particular) regularly keep poster URLs for artwork that was
 * later deleted from the CDN, so a single resolved URL is not enough.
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
    const response = await fetchRetry(apiUrl.href, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
    }, 1, fetchImpl);
    if (!response) return candidates;
    // A 200 with a non-JSON body (proxy error page, HTML challenge) must not
    // abort the whole import — skip this API's candidates and fall through.
    try {
      const data = await response.json();
      const page = Object.values(data?.query?.pages || {})[0];
      const info = page?.imageinfo?.[0];
      pushCandidate(candidates, typeof info?.thumburl === 'string' ? isAcceptableImageUrl(info.thumburl) : null);
      pushCandidate(candidates, typeof info?.url === 'string' ? isAcceptableImageUrl(info.url) : null);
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
    const response = await fetchRetry(summaryUrl, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
    }, 1, fetchImpl);
    if (response) {
      // Malformed summary JSON must not abort the import — the pageimages
      // fallback below still gets a chance to resolve the article image.
      try {
        const data = await response.json();
        pushCandidate(candidates, typeof data?.originalimage?.source === 'string' ? isAcceptableImageUrl(data.originalimage.source) : null);
        pushCandidate(candidates, typeof data?.thumbnail?.source === 'string' ? isAcceptableImageUrl(data.thumbnail.source) : null);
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
    const pageImagesResponse = await fetchRetry(pageImagesUrl.href, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
    }, 1, fetchImpl);
    if (pageImagesResponse) {
      // Same guard: a non-JSON 200 from the pageimages API must not abort
      // the import when the REST summary already produced a valid candidate.
      try {
        const data = await pageImagesResponse.json();
        const page = Object.values(data?.query?.pages || {})[0];
        pushCandidate(candidates, typeof page?.original?.source === 'string' ? isAcceptableImageUrl(page.original.source) : null);
        pushCandidate(candidates, typeof page?.thumbnail?.source === 'string' ? isAcceptableImageUrl(page.thumbnail.source) : null);
      } catch {
        // Malformed pageimages JSON — fall through.
      }
    }
    return candidates;
  }
  if (isImdbHost(host)) {
    const match = pageUrl.pathname.match(/(?:^|\/)title\/(tt\d+)/i) || pageUrl.href.match(/\b(tt\d+)\b/i);
    if (!match) return candidates;
    // IMDb pages are behind Cloudflare/AWS WAF bot protection — datacenter
    // IPs get a 202 challenge page instead of HTML. Collect OMDb AND IMDb's
    // suggestion API (not WAF-protected) as candidates: OMDb's poster URL
    // may 404 (deleted artwork) while the suggestion entry still serves
    // bytes. The WAF-protected page scrape and the Wikidata mapping are
    // only consulted when both metadata APIs come up empty.
    const omdbKey = (typeof process !== 'undefined' && process.env?.OMDB_API_KEY) || 'thewdb';
    const omdbResponse = await fetchRetry(
      'https://www.omdbapi.com/?i=' + encodeURIComponent(match[1]) + '&apikey=' + encodeURIComponent(omdbKey),
      { headers: { ...BROWSER_HEADERS, Accept: 'application/json' } },
      1,
      fetchImpl,
    );
    if (omdbResponse) {
      try {
        const data = await omdbResponse.json();
        const poster = typeof data?.Poster === 'string' ? data.Poster : '';
        if (poster && /^https:\/\//i.test(poster) && poster !== 'N/A') {
          pushCandidate(candidates, isAcceptableImageUrl(poster));
        }
      } catch {
        // Malformed OMDb JSON — fall through.
      }
    }
    // Fallback: IMDb suggestion API (the imdb.com search-box backend).
    try {
      const suggestResponse = await fetchImpl(
        'https://v2.sg.media-imdb.com/suggestion/t/' + encodeURIComponent(match[1]) + '.json',
        { headers: { ...BROWSER_HEADERS, Accept: 'application/json' }, signal: AbortSignal.timeout(12_000) },
      );
      if (suggestResponse && suggestResponse.ok) {
        const data = await suggestResponse.json();
        const entry = Array.isArray(data?.d) ? data.d.find(item => item?.id === match[1]) : null;
        const imageUrl = typeof entry?.i?.imageUrl === 'string' ? entry.i.imageUrl : '';
        if (imageUrl && /^https:\/\//i.test(imageUrl)) {
          pushCandidate(candidates, isAcceptableImageUrl(imageUrl));
        }
      }
    } catch {
      // Suggestion API unavailable — fall through.
    }
    if (!candidates.length) {
      // Last resort: scrape the page itself for og:image (works when the
      // datacenter IP is not challenged).
      const scraped = await scrapePageOgImage(pageUrl, fetchImpl);
      pushCandidate(candidates, scraped);
    }
    if (!candidates.length) {
      // Final fallback: the exact P3383/P18 Wikidata artwork mapping.
      const wikidata = await resolveWikidataImageByImdbId(match[1], fetchImpl);
      pushCandidate(candidates, wikidata);
    }
    return candidates;
  }
  return candidates;
}

function looksLikeImage(bytes) {
  if (!bytes || bytes.length < 4) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true;
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[8] === 0x57) return true;
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return true;
  if ((bytes[0] === 0x49 && bytes[1] === 0x49) || (bytes[0] === 0x4d && bytes[1] === 0x4d)) return true;
  if (bytes.length > 5 && bytes[0] === 0x3c && bytes[1] === 0x3f) return true;
  if (bytes.length > 4 && bytes[0] === 0x3c && bytes[1] === 0x73) return true;
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) return true;
  return false;
}

export async function optimizeImageBuffer(source) {
  const bytes = Buffer.isBuffer(source) ? source : Buffer.from(source);
  if (!bytes.length || bytes.length > MAX_SOURCE_BYTES) throw new Error('Image source exceeds the 50 MiB limit.');
  const metadata = await sharp(bytes, { limitInputPixels: MAX_SOURCE_PIXELS, failOn: 'error' }).metadata();
  if (!metadata.format) throw new Error('Unsupported image format.');
  if (metadata.format === 'svg') {
    const svg = bytes.toString('utf8');
    if (/<script\b|<foreignObject\b|<!DOCTYPE|<!ENTITY|(?:href|xlink:href)\s*=\s*["'](?:https?:|file:|\/\/)|url\(\s*["']?(?:https?:|file:|\/\/)/i.test(svg)) {
      throw new Error('SVG contains external or executable content.');
    }
  }
  const mimeByFormat = {
    jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
    avif: 'image/avif', tiff: 'image/tiff', bmp: 'image/bmp', svg: 'image/svg+xml',
    heif: 'image/heif', jp2: 'image/jp2', jxl: 'image/jxl', magick: 'application/octet-stream',
  };
  const mime = mimeByFormat[metadata.format];
  if (!mime) throw new Error('Unsupported image format.');

  // Re-encode PNG only, with no resize, rotate, crop, palette conversion or
  // lossy codec. Accept the candidate only when dimensions and decoded pixel
  // bytes match exactly and the resulting file is smaller.
  if (metadata.format !== 'png' || (metadata.pages || 1) > 1) return { bytes, mime };
  try {
    const sourceRaw = await sharp(bytes, { limitInputPixels: MAX_SOURCE_PIXELS, failOn: 'error' })
      .raw().toBuffer({ resolveWithObject: true });
    const candidate = await sharp(bytes, { limitInputPixels: MAX_SOURCE_PIXELS, failOn: 'error' })
      .png({ compressionLevel: 9, adaptiveFiltering: true, palette: false })
      .withMetadata()
      .toBuffer();
    if (candidate.length >= bytes.length) return { bytes, mime };
    const candidateMeta = await sharp(candidate, { limitInputPixels: MAX_SOURCE_PIXELS, failOn: 'error' }).metadata();
    if (candidateMeta.width !== metadata.width || candidateMeta.height !== metadata.height) return { bytes, mime };
    const candidateRaw = await sharp(candidate, { limitInputPixels: MAX_SOURCE_PIXELS, failOn: 'error' })
      .raw().toBuffer({ resolveWithObject: true });
    if (candidateRaw.info.width !== sourceRaw.info.width ||
        candidateRaw.info.height !== sourceRaw.info.height ||
        candidateRaw.info.channels !== sourceRaw.info.channels ||
        !candidateRaw.data.equals(sourceRaw.data)) return { bytes, mime };
    return { bytes: candidate, mime: 'image/png' };
  } catch {
    // Optimization is optional. Any decoder/encoder/verification issue keeps
    // the original bytes and must never block a valid image upload.
    return { bytes, mime };
  }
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

async function resolveWikidataImageByImdbId(imdbId, fetchImpl) {
  try {
    if (!/^tt\d+$/i.test(imdbId)) return null;
    // Prefer a title-specific poster (P3383), then a general artwork image (P18).
    const query = 'SELECT ?image WHERE { ?item wdt:P345 "' + imdbId + '". { ?item wdt:P3383 ?image. BIND(0 AS ?priority) } UNION { ?item wdt:P18 ?image. BIND(1 AS ?priority) } } ORDER BY ?priority LIMIT 1';
    const endpoint = 'https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(query);
    const response = await fetchRetry(endpoint, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/sparql-results+json' },
    }, 1, fetchImpl);
    if (!response) return null;
    const data = await response.json();
    const imageValue = data?.results?.bindings?.[0]?.image?.value;
    if (typeof imageValue !== 'string') return null;
    const imageUrl = new URL(imageValue);
    if (imageUrl.protocol !== 'https:') return null;
    if (imageUrl.hostname === 'upload.wikimedia.org' || imageUrl.hostname === 'thumb.wikimedia.org') {
      return isAcceptableImageUrl(imageUrl.href);
    }
    if (imageUrl.hostname !== 'commons.wikimedia.org') return null;
    const marker = '/wiki/Special:FilePath/';
    const markerIndex = imageUrl.pathname.indexOf(marker);
    if (markerIndex < 0) return null;
    let fileName = '';
    try {
      fileName = decodeURIComponent(imageUrl.pathname.slice(markerIndex + marker.length)).replace(/_/g, ' ');
    } catch {
      return null;
    }
    if (!fileName) return null;
    const commonsCandidates = await resolvePageImageCandidates(new URL('https://commons.wikimedia.org/wiki/File:' + encodeURIComponent(fileName)), fetchImpl);
    return commonsCandidates[0] || null;
  } catch {
    // Wikidata/Commons failures must not break manual image import.
    return null;
  }
}

export async function importImageFromUrl(rawUrl, fetchImpl = fetch) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return failure(400, 'لینک تصویر الزامی است');
  let pageUrl;
  try {
    pageUrl = new URL(rawUrl.trim());
  } catch {
    return failure(400, 'لینک تصویر یا صفحهٔ وب معتبر نیست');
  }
  // Resolve known article pages before treating HTTPS as a direct image URL.
  const direct = isKnownPageUrl(pageUrl) ? null : isAcceptableImageUrl(rawUrl.trim());
  let candidates = direct ? [direct] : null;
  if (!candidates) {
    if (pageUrl.protocol !== 'https:') {
      return failure(400, 'فقط لینک HTTPS پذیرفته می‌شود');
    }
    if (pageUrl.username || pageUrl.password || (pageUrl.port && pageUrl.port !== '443')) {
      return failure(400, 'لینک نباید شامل اطلاعات ورود یا پورت غیراستاندارد باشد');
    }
    if (isPrivateOrReservedHost(pageUrl.hostname)) {
      return failure(400, 'لینک به یک نشانی شبکهٔ داخلی اشاره می‌کند و قابل پذیرش نیست');
    }
    try {
      if (isWikiHost(pageUrl.hostname) || isImdbHost(pageUrl.hostname)) {
        candidates = await resolvePageImageCandidates(pageUrl, fetchImpl);
      } else {
        // Any other public HTTPS page: scrape og:image / twitter:image.
        const scraped = await scrapePageOgImage(pageUrl, fetchImpl);
        candidates = scraped ? [scraped] : [];
      }
    } catch {
      return failure(502, 'استخراج تصویر از صفحهٔ وب ناموفق بود؛ لینک مستقیم تصویر را امتحان کنید');
    }
    if (!candidates.length) {
      return failure(404, 'از این صفحه تصویری پیدا نشد. لینک مستقیم تصویر (پایان‌یافته با jpg/png/webp/...) یا صفحهٔ ویکی‌پدیا/IMDb را بدهید.');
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
  let pageFallbackUsed = false;
  try {
    for (let redirectCount = 0; redirectCount <= 6; redirectCount++) {
      response = await fetchImpl(target.href, {
        headers: { ...BROWSER_HEADERS, Referer: target.origin + '/' },
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || redirectCount === 6) return failure(502, 'مسیر انتقال لینک تصویر معتبر نیست');
        const redirected = isAcceptableImageUrl(new URL(location, target).href);
        if (!redirected) return failure(400, 'مسیر انتقال تصویر به نشانی غیرمجاز انجام می‌شود');
        await response.body?.cancel();
        target = redirected;
        continue;
      }
      const responseMime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (response.ok && !pageFallbackUsed && (responseMime === 'text/html' || responseMime === 'application/xhtml+xml')) {
        let html;
        try {
          html = (await readLimitedBody(response, 2 * 1024 * 1024)).toString('utf8');
        } catch (error) {
          if (error?.code === 'IMAGE_TOO_LARGE') return failure(413, 'صفحهٔ منبع بیش از حد بزرگ است');
          throw error;
        }
        const pageImage = extractPageOgImage(html, target);
        if (!pageImage) return failure(404, 'از این صفحه تصویر قابل دریافت پیدا نشد');
        target = pageImage;
        pageFallbackUsed = true;
        continue;
      }
      break;
    }

    if (!response?.ok) return failure(502, 'دریافت تصویر از منبع ناموفق بود (ممکن است مسدود یا حذف‌شده باشد)');
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > MAX_SOURCE_BYTES) {
      await response.body?.cancel();
      return failure(413, 'حجم تصویر اولیه بیشتر از ۵۰ مگابایت است');
    }
    let source;
    try {
      source = await readLimitedBody(response, MAX_SOURCE_BYTES);
    } catch (error) {
      if (error?.code === 'IMAGE_TOO_LARGE') return failure(413, 'حجم تصویر بیشتر از ۵۰ مگابایت است');
      throw error;
    }
    if (!source.length) return failure(415, 'فایل تصویر خالی است');
    if (!SUPPORTED_IMAGE_MIME_TYPES.has(mime) && !looksLikeImage(source)) {
      return failure(415, 'لینک واردشده به فایل تصویر پشتیبانی‌شده اشاره نمی‌کند');
    }

    let output;
    try {
      output = await optimizeImageBuffer(source);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('4 MiB')) return failure(413, 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است');
      return failure(415, 'فایل دریافت‌شده تصویر معتبر یا قابل پردازش نیست');
    }
    return {
      status: 200,
      body: {
        dataUrl: 'data:' + output.mime + ';base64,' + output.bytes.toString('base64'),
        mimeType: output.mime,
        size: output.bytes.length,
        source: target.hostname,
      },
    };
  } catch (error) {
    return failure(502, error?.name === 'TimeoutError' ? 'دریافت تصویر بیش از حد طول کشید' : 'خطا در دریافت و پردازش تصویر');
  }
}
