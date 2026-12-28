// Edge-side image resolution + fetch for the /api/import-image route.
//
// DESIGN GOAL: Accept ANY image source the user pastes — a direct image URL
// on any HTTPS host, a Wikipedia / Wikimedia Commons / IMDb page URL, OR any
// other public web page that exposes an og:image / twitter:image meta tag.
// Resolve and download the bytes here (on the Cloudflare Worker edge or the
// Electron host) using realistic browser headers so CDNs that bot-block
// datacenter IPs (Wikimedia, Amazon, IMDb) still serve the image, then
// forward only the raw bytes to the API service for Sharp optimization.
//
// SECURITY: Only HTTPS is accepted. Hostnames that are literal private /
// loopback / link-local / reserved IP addresses (RFC 1918, RFC 4291) are
// rejected to prevent SSRF. Non-standard ports are rejected. The response
// must actually be an image (validated by MIME + magic bytes), capped at
// 50 MiB, so a hostile URL cannot stream arbitrary data forever.

const MAX_SOURCE_BYTES = 50 * 1024 * 1024; // 50 MiB — raised from 25 so large posters work

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/x-png', 'image/webp', 'image/gif', 'image/avif',
  'image/tiff', 'image/x-tiff', 'image/bmp', 'image/x-ms-bmp', 'image/svg+xml', 'image/heic', 'image/heif',
  'image/jp2', 'image/jpx', 'image/jxl', 'image/x-icon', 'image/vnd.microsoft.icon',
  'application/octet-stream', 'binary/octet-stream',
]);

// Realistic desktop browser headers. Many CDNs (Amazon, IMDb, Wikimedia) 403
// requests that look like bots; a real Chrome User-Agent + Accept-Language
// makes the fetch behave like a normal page-view.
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

// Hosts whose page URLs we know how to resolve to a direct image via a
// documented API. Page URLs on ANY other host are handled by the generic
// og:image scraper below.
const IMDB_HOSTS = new Set(['imdb.com', 'www.imdb.com', 'm.imdb.com']);

function isWikiHost(host: string): boolean {
  return host === 'wikipedia.org' || host.endsWith('.wikipedia.org') || host === 'commons.wikimedia.org';
}
function isImdbHost(host: string): boolean {
  return host === 'imdb.com' || host === 'www.imdb.com' || host === 'm.imdb.com';
}

/** Reject hostnames that point at private / loopback / reserved addresses (SSRF guard). */
function isPrivateOrReservedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  if (h === 'metadata.google.internal' || h === 'metadata') return true;
  if (h === '169.254.169.254') return true;
  // Literal IPv4
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 192 && b === 0) return true; // IETF protocol assignments / documentation
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 203 && b === 0) return true; // documentation range
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast / reserved
  }
  // Literal IPv6 — block loopback, link-local, unique-local, unspecified
  if (h === '::1' || h === '::' || /^fe[89ab]/.test(h) || h.startsWith('fc') || h.startsWith('fd')) return true;
  if (h.startsWith('::ffff:') && isPrivateOrReservedHost(h.slice(7))) return true;
  if (h.startsWith('[') && h.endsWith(']')) {
    const inner = h.slice(1, -1);
    if (inner === '::1' || inner === '::' || inner.startsWith('fe80') || inner.startsWith('fc') || inner.startsWith('fd')) return true;
  }
  return false;
}

/** A URL is acceptable if it is HTTPS, on a standard port, not user/password-protected, and not private/reserved. */
function isAcceptableImageUrl(value: string): URL | null {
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
      let current = isAcceptableImageUrl(url);
      if (!current) return null;
      let response: Response | null = null;
      for (let redirectCount = 0; redirectCount <= 5; redirectCount++) {
        response = await fetch(current.href, {
          ...opts,
          redirect: 'manual',
          signal: opts.signal || AbortSignal.timeout(15_000),
        });
        if (response.status < 300 || response.status >= 400) break;
        const location = response.headers.get('location');
        if (!location || redirectCount === 5) {
          await response.body?.cancel();
          return null;
        }
        const redirected = isAcceptableImageUrl(new URL(location, current).href);
        if (!redirected) {
          await response.body?.cancel();
          return null;
        }
        await response.body?.cancel();
        current = redirected;
      }
      if (response?.ok) return response;
      if (response && (response.status === 429 || response.status === 503)) {
        await response.body?.cancel();
        await new Promise((x) => setTimeout(x, 2500 * (i + 1)));
        continue;
      }
      // 403/401 from a CDN usually means the bot UA was detected — don't retry forever.
      return null;
    } catch {
      if (i === retries) return null;
      await new Promise((x) => setTimeout(x, 1200));
    }
  }
  return null;
}

/** Resolve a Wikipedia / Wikimedia Commons / IMDb page URL to a direct image URL. */
async function resolveWikidataImageByImdbId(imdbId: string): Promise<URL | null> {
  try {
    if (!/^tt\d+$/i.test(imdbId)) return null;
    const query = 'SELECT ?image WHERE { ?item wdt:P345 "' + imdbId + '". { ?item wdt:P3383 ?image. BIND(0 AS ?priority) } UNION { ?item wdt:P18 ?image. BIND(1 AS ?priority) } } ORDER BY ?priority LIMIT 1';
    const endpoint = 'https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(query);
    const response = await fetchRetry(endpoint, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/sparql-results+json' },
    });
    if (!response) return null;
    const data = await response.json();
    const imageValue = data?.results?.bindings?.[0]?.image?.value;
    if (typeof imageValue !== 'string') return null;
    const imageUrl = new URL(imageValue);
    if (imageUrl.protocol === 'http:') imageUrl.protocol = 'https:';
    if (imageUrl.protocol !== 'https:') return null;
    if (imageUrl.hostname === 'upload.wikimedia.org' || imageUrl.hostname === 'thumb.wikimedia.org') {
      return isAcceptableImageUrl(imageUrl.href);
    }
    if (imageUrl.hostname !== 'commons.wikimedia.org') return null;
    const marker = '/wiki/Special:FilePath/';
    const markerIndex = imageUrl.pathname.indexOf(marker);
    if (markerIndex < 0) return null;
    const fileName = decodeURIComponent(imageUrl.pathname.slice(markerIndex + marker.length)).replace(/_/g, ' ');
    const filePage = new URL('https://commons.wikimedia.org/wiki/File:' + encodeURIComponent(fileName));
    const fileCandidates = await resolvePageImageCandidates(filePage);
    return fileCandidates[0] || null;
  } catch {
    return null;
  }
}

/**
 * Resolve IMDb's title-suggestion JSON (the imdb.com search-box backend — not
 * WAF-protected). The endpoint accepts the bare tt ID as the query, so it
 * works even when we have no title (e.g. OMDb is unreachable). A title slug
 * is used only as a second attempt for the rare cases the ID query misses.
 */
async function resolveImdbSuggestionImage(imdbId: string, title = ''): Promise<URL | null> {
  try {
    if (!/^tt\d+$/i.test(imdbId)) return null;
    const queries: string[] = [imdbId];
    const slug = title.trim().replace(/\s+/g, '_');
    if (slug) queries.push(slug);
    for (const query of queries) {
      const endpoint = 'https://v2.sg.media-imdb.com/suggestion/t/' + encodeURIComponent(query) + '.json';
      const response = await fetchRetry(endpoint, {
        headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
      });
      if (!response) continue;
      const data = await response.json();
      const match = Array.isArray(data?.d)
        ? data.d.find((item: any) => String(item?.id || '').toLowerCase() === imdbId.toLowerCase())
        : null;
      const candidate = match?.i?.imageUrl || match?.image?.url;
      if (typeof candidate !== 'string') continue;
      const image = isAcceptableImageUrl(candidate);
      if (!image || !(image.hostname === 'm.media-amazon.com' || image.hostname.endsWith('.media-amazon.com'))) continue;
      return image;
    }
    return null;
  } catch {
    return null;
  }
}

function pushUniqueTarget(list: URL[], candidate: URL | null): void {
  if (candidate && !list.some((u) => u.href === candidate.href)) list.push(candidate);
}

/**
 * Resolve a page URL to ORDERED candidate image URLs: Wikipedia / Wikimedia
 * Commons / IMDb via their APIs, and ANY other public page via the generic
 * og:image scraper. The caller downloads candidates in order and uses the
 * first one that actually serves image bytes — metadata APIs are known to
 * hand out URLs whose artwork was later removed from the CDN (OMDb does this
 * regularly), so a single "resolved" URL is not enough.
 */
async function resolvePageImageCandidates(pageUrl: URL): Promise<URL[]> {
  const host = pageUrl.hostname.toLowerCase();
  const candidates: URL[] = [];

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
    });
    if (!response) return candidates;
    const data = await response.json();
    const page = Object.values((data as any)?.query?.pages || {})[0] as any;
    const info = page?.imageinfo?.[0];
    pushUniqueTarget(candidates, typeof info?.thumburl === 'string' ? isAcceptableImageUrl(info.thumburl) : null);
    pushUniqueTarget(candidates, typeof info?.url === 'string' ? isAcceptableImageUrl(info.url) : null);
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
    });
    if (response) {
      const data = await response.json();
      pushUniqueTarget(
        candidates,
        typeof (data as any)?.originalimage?.source === 'string' ? isAcceptableImageUrl((data as any).originalimage.source) : null,
      );
      pushUniqueTarget(
        candidates,
        typeof (data as any)?.thumbnail?.source === 'string' ? isAcceptableImageUrl((data as any).thumbnail.source) : null,
      );
    }

    // Some articles have a page image but the REST summary omits it.
    // Ask MediaWiki's pageimages API before reporting that no image exists.
    const apiUrl = new URL('https://' + lang + '.wikipedia.org/w/api.php');
    apiUrl.search = new URLSearchParams({
      action: 'query',
      format: 'json',
      prop: 'pageimages',
      piprop: 'original|thumbnail',
      pithumbsize: '1600',
      redirects: '1',
      titles: title.trim(),
    }).toString();
    const pageImagesResponse = await fetchRetry(apiUrl.href, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
    });
    if (pageImagesResponse) {
      const pageImagesData = await pageImagesResponse.json();
      const page = Object.values((pageImagesData as any)?.query?.pages || {})[0] as any;
      pushUniqueTarget(candidates, typeof page?.original?.source === 'string' ? isAcceptableImageUrl(page.original.source) : null);
      pushUniqueTarget(candidates, typeof page?.thumbnail?.source === 'string' ? isAcceptableImageUrl(page.thumbnail.source) : null);
    }
    return candidates;
  }

  if (isImdbHost(host)) {
    const match = pageUrl.pathname.match(/(?:^|\/)title\/(tt\d+)/i) || pageUrl.href.match(/\b(tt\d+)\b/i);
    if (!match) return candidates;
    // IMDb's own HTML sits behind an AWS WAF bot challenge (datacenter IPs
    // get a 202 challenge page with no og:image) and the OMDb 'demo' key
    // 401s. Resolve EVERY known source, in priority order; the downloader
    // falls through when a candidate no longer serves bytes — OMDb regularly
    // keeps poster URLs for artwork Amazon has since deleted.
    const omdbUrl = new URL('https://www.omdbapi.com/');
    omdbUrl.search = new URLSearchParams({ i: match[1], apikey: process.env.OMDB_API_KEY || 'thewdb' }).toString();
    const omdbResponse = await fetchRetry(omdbUrl.href, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
    });
    let omdbTitle = '';
    if (omdbResponse) {
      const data = await omdbResponse.json();
      omdbTitle = typeof data?.Title === 'string' ? data.Title : '';
      const poster = typeof data?.Poster === 'string' && data.Poster !== 'N/A' ? data.Poster : '';
      pushUniqueTarget(candidates, poster ? isAcceptableImageUrl(poster) : null);
    }
    // The suggestion feed accepts the bare tt ID — no title needed — and
    // often contains the exact title poster even when OMDb reports Poster=N/A.
    pushUniqueTarget(candidates, await resolveImdbSuggestionImage(match[1], omdbTitle));
    pushUniqueTarget(candidates, await scrapePageOgImage(pageUrl));
    pushUniqueTarget(candidates, await resolveWikidataImageByImdbId(match[1]));
    return candidates;
  }

  // Generic public page: extract og:image / twitter:image metadata so ANY
  // news/network site with a share image works, not just the known hosts.
  pushUniqueTarget(candidates, await scrapePageOgImage(pageUrl));
  return candidates;
}

/**
 * Generic scraper: fetch a page's HTML and extract the first og:image /
 * twitter:image meta tag URL. Used for IMDb and for ANY other public page URL
 * the user pastes (news sites, network sites, etc.).
 */
async function scrapePageOgImage(pageUrl: URL): Promise<URL | null> {
  const response = await fetchRetry(pageUrl.href, {
    headers: { ...BROWSER_HEADERS, Accept: 'text/html,application/xhtml+xml' },
  });
  if (!response) return null;
  const html = await response.text();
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
    const resolved = new URL(raw, pageUrl);
    const image = isAcceptableImageUrl(resolved.href);
    if (image) return image;
  }
  return null;
}

/** Quick magic-byte sniff so a non-image response can't reach Sharp. */
function looksLikeImage(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  // PNG
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  // GIF
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true;
  // WebP — RIFF....WEBP
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[8] === 0x57) return true;
  // BMP
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return true;
  // TIFF (little-endian / big-endian)
  if ((bytes[0] === 0x49 && bytes[1] === 0x49) || (bytes[0] === 0x4d && bytes[1] === 0x4d)) return true;
  // SVG (text)
  if (bytes.length > 5 && (bytes[0] === 0x3c && bytes[1] === 0x3f) /* <?xml */ ) return true;
  if (bytes.length > 4 && bytes[0] === 0x3c && bytes[1] === 0x73 /* <svg */) return true;
  // HEIC / HEIF — ftyp box
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  // ICO
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) return true;
  return false;
}

export interface EdgeImageResult {
  buffer: ArrayBuffer;
  mime: string;
  sourceHost: string;
}

/**
 * Resolve and download an image on the edge. Accepts:
 *   - a direct image URL on ANY HTTPS host (not private/reserved);
 *   - a Wikipedia / Wikimedia Commons / IMDb page URL (resolved via API);
 *   - any other public page URL whose HTML exposes an og:image / twitter:image
 *     meta tag.
 * Returns the raw image bytes + MIME type. Throws a tagged Error on failure
 * (caller maps to the appropriate HTTP status).
 */
/**
 * Normalize common copy/paste forms of public image URLs. Browsers and image
 * hosts sometimes expose a bare hostname (for example www.example.com/a.jpg)
 * or a protocol-relative URL (//cdn.example.com/a.jpg). URL() rejects both
 * unless a scheme is supplied, so add HTTPS only for an unambiguous hostname.
 */
function parsePastedWebUrl(raw: string): URL | null {
  let value = raw.trim();
  if (!value) return null;
  // Remove a single pair of angle brackets used by copied Markdown/link text.
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  if (value.startsWith('//')) value = 'https:' + value;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    const bareHost = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i;
    if (!bareHost.test(value)) return null;
    value = 'https://' + value;
  }
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * Fast publication-time fetch for already-resolved image URLs.
 * Unlike the import workflow, this deliberately does not scrape web pages or
 * query image metadata: social publishing must not spend tens of seconds
 * resolving stale gallery URLs. The response is still validated by MIME and
 * image magic bytes, and every redirect remains subject to the SSRF guard.
 */
export async function fetchDirectImageOnEdge(rawUrl: string, timeoutMs = 6_000): Promise<EdgeImageResult> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw Object.assign(new Error('لینک تصویر الزامی است'), { statusCode: 400 });
  }
  const target = parsePastedWebUrl(rawUrl);
  if (!target) throw Object.assign(new Error('لینک تصویر معتبر نیست'), { statusCode: 400 });
  if (target.protocol === 'http:') target.protocol = 'https:';
  const safeTarget = isAcceptableImageUrl(target.href);
  if (!safeTarget) throw Object.assign(new Error('فقط لینک تصویر عمومی HTTPS پذیرفته می‌شود'), { statusCode: 400 });
  return downloadImageBytes(safeTarget, Math.max(1_000, Math.min(10_000, timeoutMs)));
}

export async function fetchImageOnEdge(rawUrl: string): Promise<EdgeImageResult> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw Object.assign(new Error('لینک تصویر الزامی است'), { statusCode: 400 });
  }

  const pageUrl = parsePastedWebUrl(rawUrl);
  if (!pageUrl) {
    throw Object.assign(new Error('لینک تصویر یا صفحهٔ وب معتبر نیست؛ نشانی کامل تصویر را وارد کنید.'), { statusCode: 400 });
  }
  // Accept pasted HTTP links by upgrading to HTTPS before any network request.
  // We intentionally never fetch plaintext HTTP, preserving the transport guard.
  if (pageUrl.protocol === 'http:') pageUrl.protocol = 'https:';
  if (pageUrl.protocol !== 'https:') {
    throw Object.assign(new Error('فقط لینک‌های HTTP/HTTPS عمومی پذیرفته می‌شوند'), { statusCode: 400 });
  }
  const directImagePath = /\.(?:jpe?g|png|webp|gif|avif|tiff?|bmp|svg|heic|heif|jp2|jxl|ico)$/i.test(pageUrl.pathname);
  const knownPage = isWikiHost(pageUrl.hostname) || isImdbHost(pageUrl.hostname);
  const directTarget = directImagePath && !knownPage ? isAcceptableImageUrl(pageUrl.href) : null;
  let candidates: URL[] = [];
  if (directTarget) {
    candidates.push(directTarget);
  } else {
    if (pageUrl.protocol !== 'https:') {
      throw Object.assign(new Error('فقط لینک HTTPS پذیرفته می‌شود'), { statusCode: 400 });
    }
    if (pageUrl.username || pageUrl.password || (pageUrl.port && pageUrl.port !== '443')) {
      throw Object.assign(new Error('لینک نباید شامل اطلاعات ورود یا پورت غیراستاندارد باشد'), { statusCode: 400 });
    }
    if (isPrivateOrReservedHost(pageUrl.hostname)) {
      throw Object.assign(new Error('لینک به یک نشانی شبکهٔ داخلی اشاره می‌کند و قابل پذیرش نیست'), { statusCode: 400 });
    }
    // Resolve candidate image URLs: known hosts (Wikipedia / Commons / IMDb)
    // via their APIs, any other page via og:image metadata.
    try {
      candidates = await resolvePageImageCandidates(pageUrl);
    } catch {
      throw Object.assign(new Error('استخراج تصویر از صفحهٔ وب ناموفق بود؛ لینک مستقیم تصویر را امتحان کنید'), { statusCode: 502 });
    }
    // Some CDNs expose direct image bytes at extensionless HTTPS URLs.
    // Try that URL only after webpage metadata resolution has been attempted.
    if (!candidates.length && !knownPage) {
      const extensionless = isAcceptableImageUrl(pageUrl.href);
      if (extensionless) candidates.push(extensionless);
    }
    if (!candidates.length) {
      throw Object.assign(
        new Error('از این صفحه تصویری پیدا نشد. لینک مستقیم تصویر (پایان‌یافته با jpg/png/webp/...) یا صفحهٔ ویکی‌پدیا/IMDb را بدهید.'),
        { statusCode: 404 },
      );
    }
  }

  // Download the image bytes on the edge, trying candidates in order so a
  // stale resolver URL (deleted CDN artwork) cannot abort the whole import.
  return await downloadFirstAvailableImage(candidates);
}

/**
 * Download one target's image bytes on the edge, following redirects. Each
 * redirect must land on an acceptable (HTTPS, non-private) host. Throws a
 * tagged Error on failure (caller maps to the appropriate HTTP status).
 */
async function downloadImageBytes(initial: URL, timeoutMs = 20_000): Promise<EdgeImageResult> {
  let response: Response | null = null;
  let current = initial;
  const signal = AbortSignal.timeout(timeoutMs);
  for (let redirectCount = 0; redirectCount <= 5; redirectCount++) {
    response = await fetch(current.href, {
      headers: { ...BROWSER_HEADERS, Referer: current.origin + '/' },
      redirect: 'manual',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || redirectCount === 5) {
        throw Object.assign(new Error('مسیر انتقال لینک تصویر معتبر نیست'), { statusCode: 502 });
      }
      const redirected = isAcceptableImageUrl(new URL(location, current).href);
      if (!redirected) {
        throw Object.assign(new Error('مسیر انتقال تصویر به نشانی غیرمجاز انجام می‌شود'), { statusCode: 400 });
      }
      await response.body?.cancel();
      current = redirected;
      continue;
    }
    break;
  }

  if (!response || !response.ok) {
    throw Object.assign(new Error('دریافت تصویر از منبع ناموفق بود (ممکن است مسدود یا حذف‌شده باشد)'), { statusCode: 502 });
  }
  const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > MAX_SOURCE_BYTES) {
    await response.body?.cancel();
    throw Object.assign(new Error('حجم تصویر اولیه بیشتر از ۵۰ مگابایت است'), { statusCode: 413 });
  }

  // Read the body with a hard cap so a hostile server can't stream forever.
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_SOURCE_BYTES) {
      throw Object.assign(new Error('حجم تصویر بیشتر از ۵۰ مگابایت است'), { statusCode: 413 });
    }
    if (!SUPPORTED_IMAGE_MIME_TYPES.has(mime) && !looksLikeImage(bytes)) {
      throw Object.assign(new Error('لینک به فایل تصویر پشتیبانی‌شده اشاره نمی‌کند'), { statusCode: 415 });
    }
    return { buffer: bytes.buffer, mime: mime || 'image/jpeg', sourceHost: current.hostname };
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
        throw Object.assign(new Error('حجم تصویر بیشتر از ۵۰ مگابایت است'), { statusCode: 413 });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // Validate by magic bytes when the server didn't send a known image MIME
  // (many CDNs serve images as application/octet-stream).
  if (!SUPPORTED_IMAGE_MIME_TYPES.has(mime) && !looksLikeImage(merged)) {
    throw Object.assign(new Error('لینک به فایل تصویر پشتیبانی‌شده اشاره نمی‌کند'), { statusCode: 415 });
  }
  return { buffer: merged.buffer, mime: mime || 'image/jpeg', sourceHost: current.hostname };
}

/**
 * Try candidates in order and return the first one that actually serves
 * image bytes. A metadata source that 404s/403s (stale OMDb poster, removed
 * page image) must not abort the import when a lower-priority candidate
 * still works.
 */
async function downloadFirstAvailableImage(targets: URL[]): Promise<EdgeImageResult> {
  let lastError: any = null;
  for (const target of targets) {
    try {
      return await downloadImageBytes(target);
    } catch (error: any) {
      lastError = error;
    }
  }
  throw lastError || Object.assign(new Error('دریافت تصویر از منبع ناموفق بود (ممکن است مسدود یا حذف‌شده باشد)'), { statusCode: 502 });
}
