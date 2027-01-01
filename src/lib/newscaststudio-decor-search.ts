import { extractPublisherArticleText } from './publisher-content-extractor';
import { fetchPublisherPage } from './publisher-browser-fetch';

export type NewscastStudioImageCandidate = {
  url: string;
  sourceUrl: string;
  description: string;
  licenseStatus: 'unknown';
  license: string;
  provider: 'newscaststudio-direct';
};

type PublisherPage = {
  title: string;
  description: string;
  text: string;
  images: Array<{ url: string; alt: string }>;
};

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const IMAGE_EXT = /\.(?:jpe?g|png|webp|avif|gif)(?:$|\?)/i;
const DESIGN_CONTEXT = /\b(?:studio|stage|set|decor|decoration|interior|broadcast|newsroom|television|production design|lighting|anchor desk|control room|scenic|behind the scenes)\b|استودیو|دکور|صحنه|تلویزیون|پخش|طراحی/i;
const IMAGE_EXCLUSIONS = /\b(?:logo|icon|avatar|sprite|tracking|pixel|author|profile|social|newsletter|advertisement|lazy_placeholder|placeholder|transparent|blank)\b|لوگو/i;

function decodeHtml(value: string): string {
  return value
    .replace(/&nbsp;|&#160;|&#xA0;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, digits: string) => {
      const code = Number(digits);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    });
}

function getAttr(tag: string, name: string): string {
  const pattern = new RegExp('\\b' + name + '\\s*=\\s*("[^"]*"|\\x27[^\\x27]*\\x27|[^\\s>]+)', 'i');
  const match = tag.match(pattern);
  return decodeHtml((match?.[1] || '').replace(/^["']|["']$/g, ''));
}

function cleanText(value: string): string {
  return decodeHtml(value
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ').trim()).slice(0, 1800);
}

function normalizeTitle(value: string): string {
  return String(value || '').normalize('NFKC').toLocaleLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ').trim()
    .replace(/^the\s+/, '');
}

function exactProgrammeMatch(evidence: string, titles: string[]): boolean {
  const normalized = ' ' + normalizeTitle(evidence) + ' ';
  return titles.some(title => {
    const identity = normalizeTitle(title);
    return identity.length >= 4 && normalized.includes(' ' + identity + ' ');
  });
}

function isPublicHttpsImage(raw: string, baseUrl: URL): URL | null {
  try {
    const url = new URL(raw, baseUrl);
    if (url.protocol !== 'https:' || !url.hostname.includes('.') || url.username || url.password ||
        url.hostname === 'localhost' || url.hostname.endsWith('.localhost') ||
        /^127\.|^10\.|^192\.168\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(url.hostname)) return null;
    if (IMAGE_EXCLUSIONS.test(url.pathname + ' ' + url.search)) return null;
    return url;
  } catch { return null; }
}

export function extractNewscastStudioGalleryImages(html: string, pageUrl: URL, pageTitle: string): NewscastStudioImageCandidate[] {
  const article = html.match(/<article\b[^>]*>[\s\S]*?<\/article>/i)?.[0]
    || html.match(/<main\b[^>]*>[\s\S]*?<\/main>/i)?.[0]
    || html;
  const content = article
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:nav|footer|aside|form|script|style|svg|iframe|noscript)\b[^>]*>[\s\S]*?<\/(?:nav|footer|aside|form|script|style|svg|iframe|noscript)>/gi, ' ')
    .replace(/<(?:div|section)[^>]*(?:class|id)=["'][^"']*(?:ad|advert|sponsor|newsletter|cookie|consent|related|share|social|sidebar|widget|subscribe)[^"']*["'][^>]*>[\s\S]*?<\/(?:div|section)>/gi, ' ');
  const images: Array<{ url: string; alt: string }> = [];
  const seen = new Set<string>();
  const add = (raw: string, alt: string) => {
    const url = isPublicHttpsImage(raw, pageUrl);
    if (!url || seen.has(url.href)) return;
    seen.add(url.href);
    images.push({ url: url.href, alt: (alt || pageTitle).slice(0, 500) });
  };

  // Gallery pages often link each full-resolution photograph from its thumbnail.
  for (const match of content.matchAll(/<a\b([^>]*)>([\s\S]{0,5000}?)<\/a>/gi)) {
    const tag = '<a ' + match[1] + '>';
    const href = getAttr(tag, 'href');
    const inner = match[2];
    const alt = cleanText(inner.match(/<img\b[^>]*>/i)?.[0] ? getAttr(inner.match(/<img\b[^>]*>/i)![0], 'alt') : '') || pageTitle;
    if (href && IMAGE_EXT.test(href)) add(href, alt);
  }

  for (const match of content.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
    const tag = match[0];
    const srcset = (getAttr(tag, 'data-srcset') || getAttr(tag, 'srcset')).split(',').map(value => value.trim()).filter(Boolean);
    const largestSrc = srcset.length ? srcset[srcset.length - 1].split(/\s+/)[0] : '';
    const raw = getAttr(tag, 'data-original') || getAttr(tag, 'data-large_image') ||
      getAttr(tag, 'data-lazy-src') || getAttr(tag, 'data-src') || largestSrc || getAttr(tag, 'src');
    if (raw) {
      const alt = getAttr(tag, 'alt') || getAttr(tag, 'title') || pageTitle;
      const resolved = isPublicHttpsImage(raw, pageUrl);
      if (resolved) {
        // NewscastStudio's NextGEN gallery exposes the full gallery as
        // /thumbs/thumbs_<filename> thumbnails, while the original is stored
        // one directory above as /<filename>. Prefer the original image URL.
        const originalPath = resolved.pathname.replace(/\/thumbs\/thumbs_([^/]+)$/i, '/$1');
        if (originalPath !== resolved.pathname) {
          const original = new URL(resolved.href);
          original.pathname = originalPath;
          add(original.href, alt);
        } else {
          add(resolved.href, alt);
        }
      }
    }
    if (images.length >= 16) break;
  }

  const ogImage = html.match(/<meta[^>]+(?:property|name)=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:image(?::secure_url)?["']/i);
  if (ogImage?.[1]) add(ogImage[1], pageTitle);
  return images.slice(0, 8).map(image => ({
    url: image.url,
    sourceUrl: pageUrl.href,
    description: ['NewscastStudio', pageTitle, image.alt].filter(Boolean).join(' — ').slice(0, 1200),
    licenseStatus: 'unknown' as const,
    license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
    provider: 'newscaststudio-direct' as const,
  }));
}

async function inspectNewscastStudioPage(pageUrl: URL, fetchImpl: typeof fetch, allowBrowserRun = false): Promise<PublisherPage | null> {
  try {
    const response = await fetchPublisherPage(pageUrl.href, {
      headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(4500),
    }, fetchImpl, allowBrowserRun);
    if (!response.ok) return null;
    const html = (await response.text()).slice(0, 2_500_000);
    const meta = (name: string): string => {
      const first = html.match(new RegExp('<meta[^>]+(?:property|name)=["\\x27]' + name + '["\\x27][^>]*content=["\\x27]([^"\\x27]+)', 'i'));
      const second = html.match(new RegExp('<meta[^>]+content=["\\x27]([^"\\x27]+)["\\x27][^>]*(?:property|name)=["\\x27]' + name + '["\\x27]', 'i'));
      return decodeHtml(first?.[1] || second?.[1] || '');
    };
    const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '';
    const title = meta('og:title') || meta('twitter:title') || cleanText(h1) ||
      cleanText(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    const description = meta('og:description') || meta('description') || '';
    const text = extractPublisherArticleText(html);
    const images = extractNewscastStudioGalleryImages(html, pageUrl, title).map(image => ({ url: image.url, alt: image.description }));
    if (!title && !text && !images.length) return null;
    return { title, description, text, images };
  } catch {
    return null;
  }
}

/**
 * Searches NewscastStudio directly by programme name, then opens matching
 * gallery/article pages and extracts the actual gallery photographs.
 * No Tavily, Serper, Firecrawl or other search API key is used here.
 */
export async function searchNewscastStudioDecorImages(
  titleVariants: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<NewscastStudioImageCandidate[]> {
  const titles = [...new Set(titleVariants.map(value => String(value || '').trim()).filter(value => value.length >= 3))].slice(0, 5);
  const primary = titles[0] || '';
  if (!primary) return [];
  const searchUrl = 'https://www.newscaststudio.com/?s=' + encodeURIComponent(primary);
  const output: NewscastStudioImageCandidate[] = [];
  const seenImages = new Set<string>();
  const pages: Array<{ url: URL; title: string; evidence: string; cardImages: Array<{ url: string; alt: string }> }> = [];
  const seenPages = new Set<string>();
  const baseUrl = new URL('https://www.newscaststudio.com/');

  const addPage = (rawUrl: string, title: string, evidence: string, cardImages: Array<{ url: string; alt: string }> = []) => {
    try {
      const pageUrl = new URL(rawUrl, searchUrl);
      if (pageUrl.protocol !== 'https:' || !/(^|\.)newscaststudio\.com$/i.test(pageUrl.hostname) ||
          /\.(?:jpe?g|png|webp|avif|gif)(?:$|\?)/i.test(pageUrl.pathname) ||
          /\/(?:tag|category|author|page)\//i.test(pageUrl.pathname) || seenPages.has(pageUrl.href)) return;
      if (!exactProgrammeMatch([title, evidence, pageUrl.pathname].join(' '), titles)) return;
      seenPages.add(pageUrl.href);
      pages.push({ url: pageUrl, title: cleanText(title || pageUrl.pathname), evidence: cleanText(evidence || title), cardImages });
    } catch { /* ignore malformed publisher links */ }
  };

  const parseSearchHtml = (html: string) => {
    const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]{0,18000}?)<\/a>/gi)].slice(0, 320);
    for (const match of anchors) {
      const tag = '<a ' + match[1] + '>';
      const href = getAttr(tag, 'href');
      if (!href) continue;
      const anchorText = cleanText(getAttr(tag, 'aria-label') + ' ' + getAttr(tag, 'title') + ' ' + match[2]);
      const cardImages: Array<{ url: string; alt: string }> = [];
      for (const imageTag of match[2].matchAll(/<(?:img|source)\b[^>]*>/gi)) {
        const raw = getAttr(imageTag[0], 'data-large_image') || getAttr(imageTag[0], 'data-lazy-src') ||
          getAttr(imageTag[0], 'data-src') || getAttr(imageTag[0], 'src');
        const imageUrl = raw ? isPublicHttpsImage(raw, baseUrl) : null;
        if (imageUrl) cardImages.push({ url: imageUrl.href, alt: getAttr(imageTag[0], 'alt') || anchorText });
      }
      addPage(href, anchorText, anchorText, cardImages);
      if (pages.length >= 12) break;
    }
  };

  const parseRss = (xml: string) => {
    for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
      const item = match[1] || '';
      const readTag = (name: string) => {
        const raw = item.match(new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'i'))?.[1] || '';
        return decodeHtml(raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
      };
      const title = cleanText(readTag('title'));
      const rawLink = cleanText(readTag('link') || readTag('guid'));
      const description = readTag('description');
      const encoded = readTag('content:encoded');
      const evidence = [title, cleanText(description), cleanText(encoded)].join(' ');
      if (!title || !rawLink || !exactProgrammeMatch(evidence, titles)) continue;
      const cardImages: Array<{ url: string; alt: string }> = [];
      const addImage = (raw: string, alt: string) => {
        const imageUrl = isPublicHttpsImage(raw, baseUrl);
        if (imageUrl && !cardImages.some(image => image.url === imageUrl.href)) cardImages.push({ url: imageUrl.href, alt: alt || title });
      };
      for (const mediaTag of item.matchAll(/<(?:media:content|media:thumbnail|enclosure)\b[^>]*>/gi)) {
        addImage(getAttr(mediaTag[0], 'url') || getAttr(mediaTag[0], 'href'), title);
      }
      for (const image of extractNewscastStudioGalleryImages([description, encoded].join(' '), baseUrl, title).map(candidate => ({ url: candidate.url, alt: candidate.description }))) addImage(image.url, image.alt);
      addPage(rawLink, title, evidence, cardImages);
      if (pages.length >= 12) break;
    }
  };

  try {
    console.info('[newscaststudio-images] search_started', { queryLength: primary.length });
    let htmlSearchSucceeded = false;
    try {
      const response = await fetchPublisherPage(searchUrl, {
        headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(4000),
      }, fetchImpl, true);
      console.info('[newscaststudio-images] html_search_response', { status: response.status, ok: response.ok });
      if (response.ok) {
        parseSearchHtml((await response.text()).slice(0, 1_800_000));
        htmlSearchSucceeded = true;
      }
    } catch (error) {
      console.warn('[newscaststudio-images] html_search_failed', { error: error instanceof Error ? error.name : 'unknown' });
    }

    // NewscastStudio's own WordPress search endpoint is still a direct publisher
    // search. Use it when the public HTML search is blocked or returns no cards.
    if (!pages.length) {
      const restUrl = 'https://www.newscaststudio.com/wp-json/wp/v2/search?search=' +
        encodeURIComponent(primary) + '&per_page=12';
      try {
        const response = await fetchImpl(restUrl, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(3000),
        });
        console.info('[newscaststudio-images] rest_search_response', { status: response.status, ok: response.ok });
        if (response.ok) {
          const rows = await response.json() as any;
          for (const item of Array.isArray(rows) ? rows : []) {
            const title = cleanText(String(item?.title?.rendered || item?.title || ''));
            const url = String(item?.url || '').trim();
            addPage(url, title, title);
          }
        }
      } catch (error) {
        console.warn('[newscaststudio-images] rest_search_failed', { error: error instanceof Error ? error.name : 'unknown' });
      }
    }

    // RSS is the final publisher-owned search route. It can expose image
    // enclosures/content even when both HTML and REST endpoints return 403.
    if (!pages.length) {
      const rssUrl = searchUrl + '&feed=rss2';
      try {
        const response = await fetchImpl(rssUrl, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/xml, text/xml', 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(3000),
        });
        console.info('[newscaststudio-images] rss_search_response', { status: response.status, ok: response.ok });
        if (response.ok) parseRss((await response.text()).slice(0, 1_500_000));
      } catch (error) {
        console.warn('[newscaststudio-images] rss_search_failed', { error: error instanceof Error ? error.name : 'unknown' });
      }
    }

    // Prefer the exact SetStudio gallery and reserve one Browser Run detail
    // fetch for that strongest candidate; the search page is the other bounded call.
    pages.sort((a, b) => Number(/^\/setstudio\//i.test(b.url.pathname)) - Number(/^\/setstudio\//i.test(a.url.pathname)));
    const inspected = await Promise.all(pages.slice(0, 8).map(async (page, pageIndex) => {
      const detail = await inspectNewscastStudioPage(page.url, fetchImpl, pageIndex === 0);
      const isSetStudioGallery = /^\/setstudio\/[^/]+\/?$/i.test(page.url.pathname);
      // A verified NewscastStudio search card/RSS item may itself contain a
      // usable image even when the gallery page blocks server-side inspection.
      if (!detail && !isSetStudioGallery && !page.cardImages.length) return null;
      const evidence = [page.evidence, detail?.title, detail?.description, detail?.text].filter(Boolean).join(' ');
      if (!exactProgrammeMatch(evidence, titles) || !(DESIGN_CONTEXT.test(evidence) || isSetStudioGallery)) return null;
      return { page, detail };
    }));

    for (const item of inspected) {
      if (!item) continue;
      const gallerySlug = item.page.url.pathname.split('/').filter(Boolean).pop()?.replace(/-/g, ' ') || '';
      const galleryTitle = [gallerySlug, item.detail?.title, item.page.title].filter(Boolean).join(' ');
      const isExactProgrammeGallery = /^\/setstudio\/[^/]+\/?$/i.test(item.page.url.pathname) &&
        exactProgrammeMatch(galleryTitle, titles);
      // Do not import photographs from articles that merely mention this programme.
      const pageImages = isExactProgrammeGallery
        ? [...(item.detail?.images || []), ...item.page.cardImages]
        : [];
      for (const image of pageImages) {
        if (output.length >= 8) break;
        if (seenImages.has(image.url)) continue;
        seenImages.add(image.url);
        output.push({
          url: image.url,
          sourceUrl: item.page.url.href,
          description: ['NewscastStudio', item.detail?.title || item.page.title, item.detail?.description, image.alt].filter(Boolean).join(' — ').slice(0, 1200),
          licenseStatus: 'unknown',
          license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
          provider: 'newscaststudio-direct',
        });
      }
      if (output.length >= 8) break;
    }
    console.info('[newscaststudio-images] search_completed', {
      htmlSearchSucceeded, pages: pages.length, inspected: inspected.filter(Boolean).length, images: output.length,
    });
  } catch (error) {
    console.warn('[newscaststudio-images] search_failed', { error: error instanceof Error ? error.name : 'unknown' });
  }
  return output.slice(0, 8);
}
