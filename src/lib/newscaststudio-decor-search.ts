import { extractPublisherArticleText } from './publisher-content-extractor';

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
const IMAGE_EXCLUSIONS = /\b(?:logo|icon|avatar|sprite|tracking|pixel|author|profile|social|newsletter|advertisement)\b|لوگو/i;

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

function extractGalleryImages(html: string, pageUrl: URL, pageTitle: string): Array<{ url: string; alt: string }> {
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
    const srcset = getAttr(tag, 'srcset').split(',').map(value => value.trim()).filter(Boolean);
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
        const originalPath = resolved.pathname.replace(/\\/thumbs\\/thumbs_([^/]+)$/i, '/$1');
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
  return images.slice(0, 16);
}

async function inspectNewscastStudioPage(pageUrl: URL, fetchImpl: typeof fetch): Promise<PublisherPage | null> {
  try {
    const response = await fetchImpl(pageUrl.href, {
      headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(6500),
    });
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
    const images = extractGalleryImages(html, pageUrl, title);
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

  try {
    const response = await fetchImpl(searchUrl, {
      headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) return output;
    const html = (await response.text()).slice(0, 1_800_000);
    const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]{0,18000}?)<\/a>/gi)].slice(0, 320);
    const pages: Array<{ url: URL; title: string; evidence: string; cardImages: Array<{ url: string; alt: string }> }> = [];
    const seenPages = new Set<string>();

    for (const match of anchors) {
      const tag = '<a ' + match[1] + '>';
      const href = getAttr(tag, 'href');
      if (!href) continue;
      let pageUrl: URL;
      try {
        pageUrl = new URL(href, searchUrl);
        if (pageUrl.protocol !== 'https:' || !/(^|\.)newscaststudio\.com$/i.test(pageUrl.hostname) ||
            /\.(?:jpe?g|png|webp|avif|gif)(?:$|\?)/i.test(pageUrl.pathname) ||
            /\/(?:tag|category|author|page)\//i.test(pageUrl.pathname)) continue;
      } catch { continue; }
      const anchorText = cleanText(getAttr(tag, 'aria-label') + ' ' + getAttr(tag, 'title') + ' ' + match[2]);
      if (!exactProgrammeMatch(anchorText, titles) || seenPages.has(pageUrl.href)) continue;
      seenPages.add(pageUrl.href);
      const cardImages: Array<{ url: string; alt: string }> = [];
      for (const imageTag of match[2].matchAll(/<(?:img|source)\b[^>]*>/gi)) {
        const raw = getAttr(imageTag[0], 'data-large_image') || getAttr(imageTag[0], 'data-lazy-src') ||
          getAttr(imageTag[0], 'data-src') || getAttr(imageTag[0], 'src');
        if (!raw) continue;
        const imageUrl = isPublicHttpsImage(raw, pageUrl);
        if (imageUrl) cardImages.push({ url: imageUrl.href, alt: getAttr(imageTag[0], 'alt') || anchorText });
      }
      pages.push({ url: pageUrl, title: anchorText, evidence: anchorText, cardImages });
      if (pages.length >= 8) break;
    }

    const inspected = await Promise.all(pages.map(async page => {
      const detail = await inspectNewscastStudioPage(page.url, fetchImpl);
      const isSetStudioGallery = /^\\/setstudio\\/[^/]+\\/?$/i.test(page.url.pathname);
      // Some NewscastStudio gallery pages return an anti-bot interstitial to
      // server-side fetches. The site's own exact-title search card is still
      // authoritative for the gallery URL and its preview image, so retain
      // that candidate instead of dropping the entire direct-source lane.
      if (!detail && !isSetStudioGallery) return null;
      const evidence = [page.evidence, detail?.title, detail?.description, detail?.text].filter(Boolean).join(' ');
      if (!exactProgrammeMatch(evidence, titles) || !(DESIGN_CONTEXT.test(evidence) || isSetStudioGallery)) return null;
      return { page, detail };
    }));

    for (const item of inspected) {
      if (!item) continue;
      const pageImages = [...(item.detail?.images || []), ...item.page.cardImages];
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
  } catch {
    // This no-key source is optional; a failure must never block the selected image provider.
  }
  return output;
}
