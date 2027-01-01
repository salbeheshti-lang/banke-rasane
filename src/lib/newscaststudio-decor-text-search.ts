import { extractPublisherArticleText } from '@/lib/publisher-content-extractor';
import { fetchPublisherPage } from '@/lib/publisher-browser-fetch';
import { extractNewscastStudioGalleryImages, type NewscastStudioImageCandidate } from '@/lib/newscaststudio-decor-search';

export type NewscastStudioDecorTextSource = {
  title: string;
  url: string;
  excerpt: string;
  sourceType: 'newscaststudio-direct';
  seasonLabel: string;
};

export type NewscastStudioDecorTextReview = {
  title: string;
  url: string;
  snippet: string;
  reason: string;
  status: 'needs_review' | 'page_unavailable';
};

export type NewscastStudioDecorTextResult = {
  sources: NewscastStudioDecorTextSource[];
  reviewCandidates: NewscastStudioDecorTextReview[];
  images: NewscastStudioImageCandidate[];
  diagnostics: {
    configured: true;
    provider: 'newscaststudio-direct';
    searchUrl: string;
    searchSucceeded: boolean;
    candidates: number;
    pagesInspected: number;
    accepted: number;
    needsReview: number;
    errors: string[];
  };
};

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const DESIGN_CONTEXT = /\b(?:set|studio|stage|soundstage|scenic|production)\b[^.!?؟;]{0,120}\b(?:design|designer|decoration|decorator|construction|build|gallery|tour|reveal|lighting|layout|expansion|expanded|enlarged|features?|includes?|unveiled|redesigned|built|constructed|renovated)\b|\b(?:design|designer|decoration|decorator|construction|build|gallery|tour|reveal|lighting|layout|expansion|expanded|enlarged|features?|includes?|unveiled|redesigned|built|constructed|renovated)\b[^.!?؟;]{0,120}\b(?:set|studio|stage|soundstage|scenic|production)\b|دکور|طراحی صحنه|طراحی تولید|استودیو|نورپردازی/i;

function decodeHtml(value: string): string {
  return String(value || '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_match, digits) => String.fromCodePoint(Math.min(0x10ffff, Number(digits) || 32)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(hex, 16) || 32)));
}

function plainText(value: string): string {
  return decodeHtml(String(value || '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

function normalize(value: string): string {
  return String(value || '').normalize('NFKC').toLocaleLowerCase()
    .replace(/[’‘'"`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

function titleMatches(text: string, titleVariants: string[]): boolean {
  const haystack = normalize(text);
  return titleVariants.some(title => {
    const needle = normalize(title);
    return needle.length >= 5 && haystack.includes(needle);
  });
}

function isSafeNewscastStudioUrl(raw: string, base: string): URL | null {
  try {
    const url = new URL(raw, base);
    if (url.protocol !== 'https:' || !/(^|\.)newscaststudio\.com$/i.test(url.hostname)) return null;
    if (/\.(?:jpe?g|png|webp|avif|gif|pdf)(?:$|\?)/i.test(url.pathname)) return null;
    if (/\/(?:tag|category|author|page|wp-json)\//i.test(url.pathname)) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Free, direct publisher lane for décor text. It searches NewscastStudio itself
 * and reads only exact-programme pages; it never calls Tavily, Serper, Firecrawl,
 * or sends API credentials. Blocked/short pages are kept for manual review,
 * never promoted to confirmed evidence.
 */
export async function searchNewscastStudioDecorText(
  titleVariants: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<NewscastStudioDecorTextResult> {
  const titles = [...new Set(titleVariants.map(value => String(value || '').trim()).filter(value => value.length >= 3))].slice(0, 5);
  const primary = titles[0] || '';
  const searchUrl = primary ? 'https://www.newscaststudio.com/?s=' + encodeURIComponent(primary) : '';
  const result: NewscastStudioDecorTextResult = {
    sources: [],
    reviewCandidates: [],
    images: [],
    diagnostics: {
      configured: true, provider: 'newscaststudio-direct', searchUrl,
      searchSucceeded: false, candidates: 0, pagesInspected: 0, accepted: 0, needsReview: 0, errors: [],
    },
  };
  if (!primary) return result;

  try {
    const pages: Array<{ url: URL; title: string; snippet: string }> = [];
    const seen = new Set<string>();
    const response = await fetchPublisherPage(searchUrl, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(4000),
    }, fetchImpl, true);
    if (response.ok) {
      result.diagnostics.searchSucceeded = true;
      const html = (await response.text()).slice(0, 1_800_000);
      for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]{0,18000}?)<\/a>/gi)) {
        const attrs = match[1] || '';
        const tag = '<a ' + attrs + '>';
        const href = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1] || '';
        const anchorText = plainText(match[2] || '');
        const linkTitle = decodeHtml(tag.match(/\btitle\s*=\s*["']([^"']+)["']/i)?.[1] || '');
        const ariaLabel = decodeHtml(tag.match(/\baria-label\s*=\s*["']([^"']+)["']/i)?.[1] || '');
        const imageAlts = [...(match[2] || '').matchAll(/<img\b[^>]*\balt\s*=\s*["']([^"']+)["'][^>]*>/gi)].map(image => decodeHtml(image[1]));
      const evidence = [anchorText, linkTitle, ariaLabel, ...imageAlts, href].filter(Boolean).join(' ');
        if (!titleMatches(evidence, titles)) continue;
        const url = isSafeNewscastStudioUrl(href, searchUrl);
        if (!url || seen.has(url.href)) continue;
        if (!/^\/setstudio\//i.test(url.pathname) && !DESIGN_CONTEXT.test(evidence)) continue;
        seen.add(url.href);
        pages.push({ url, title: (linkTitle || anchorText || primary).slice(0, 300), snippet: evidence.slice(0, 1800) });
        if (pages.length >= 6) break;
      }
    } else {
      result.diagnostics.errors.push('NEWSCASTSTUDIO_SEARCH_HTTP_' + response.status);
    }

    // Only call REST/RSS when the HTML publisher search found no exact-programme page.
    // Once a matching gallery exists, extra blocked endpoints add noise and consume time.
    if (!pages.length) {
      const restUrl = 'https://www.newscaststudio.com/wp-json/wp/v2/search?search=' +
        encodeURIComponent(primary) + '&per_page=12';
      try {
        const restResponse = await fetchPublisherPage(restUrl, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(3000),
        }, fetchImpl);
        if (restResponse.ok) {
          const rows = await restResponse.json() as Array<any>;
          for (const row of Array.isArray(rows) ? rows : []) {
            const title = String(row?.title?.rendered || row?.title || '').trim();
            const url = isSafeNewscastStudioUrl(String(row?.url || ''), restUrl);
            const evidence = title + ' ' + String(row?.excerpt?.rendered || row?.excerpt || '');
            if (!url || !titleMatches(evidence, titles) ||
                (!/^\/setstudio\//i.test(url.pathname) && !DESIGN_CONTEXT.test(evidence)) || seen.has(url.href)) continue;
            seen.add(url.href);
            pages.push({ url, title: title.slice(0, 300), snippet: evidence.slice(0, 1800) });
            if (pages.length >= 6) break;
          }
          if (pages.length) result.diagnostics.searchSucceeded = true;
        } else {
          result.diagnostics.errors.push('NEWSCASTSTUDIO_REST_SEARCH_HTTP_' + restResponse.status);
        }
      } catch {
        result.diagnostics.errors.push('NEWSCASTSTUDIO_REST_SEARCH_FAILED');
      }
    }
    // RSS is a final direct-source fallback, used only when HTML and REST found no page.
    if (!pages.length) {
      const rssUrl = 'https://www.newscaststudio.com/?s=' + encodeURIComponent(primary) + '&feed=rss2';
      try {
        const rssResponse = await fetchPublisherPage(rssUrl, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/xml, text/xml', 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(3000),
        }, fetchImpl);
        if (rssResponse.ok) {
          const xml = (await rssResponse.text()).slice(0, 1_500_000);
          for (const block of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
            const item = block[1] || '';
            const readTag = (name: string) => {
              const raw = item.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + name + '>', 'i'))?.[1] || '';
              return plainText(raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
            };
            const title = readTag('title');
            const rawLink = readTag('link') || readTag('guid');
            const description = readTag('description') || readTag('content:encoded');
            const url = isSafeNewscastStudioUrl(rawLink, rssUrl);
            const evidence = title + ' ' + description;
            if (!url || !titleMatches(evidence, titles) ||
                (!/^\/setstudio\//i.test(url.pathname) && !DESIGN_CONTEXT.test(evidence)) || seen.has(url.href)) continue;
            seen.add(url.href);
            pages.push({ url, title: title.slice(0, 300), snippet: evidence.slice(0, 1800) });
            if (pages.length >= 6) break;
          }
          if (pages.length) result.diagnostics.searchSucceeded = true;
        } else {
          result.diagnostics.errors.push('NEWSCASTSTUDIO_RSS_SEARCH_HTTP_' + rssResponse.status);
        }
      } catch {
        result.diagnostics.errors.push('NEWSCASTSTUDIO_RSS_SEARCH_FAILED');
      }
    }

    // Prefer the publisher's dedicated SetStudio gallery page so the single
    // bounded Browser Run detail fetch is spent on the strongest exact-programme candidate.
    pages.sort((a, b) => Number(/^\/setstudio\//i.test(b.url.pathname)) - Number(/^\/setstudio\//i.test(a.url.pathname)));
    result.diagnostics.candidates = pages.length;

    const inspected = await Promise.all(pages.slice(0, 5).map(async (page, pageIndex) => {
      result.diagnostics.pagesInspected += 1;
      try {
        const pageResponse = await fetchPublisherPage(page.url.href, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(4500),
        }, fetchImpl, pageIndex === 0);
        if (!pageResponse.ok) {
          return { page, title: page.title, text: '', images: [] as NewscastStudioImageCandidate[], status: 'page_unavailable' as const };
        }
        const pageHtml = (await pageResponse.text()).slice(0, 2_500_000);
        const meta = (name: string): string => {
          const first = pageHtml.match(new RegExp('<meta[^>]+(?:property|name)=["\\x27]' + name + '["\\x27][^>]*content=["\\x27]([^"\\x27]+)', 'i'));
          const second = pageHtml.match(new RegExp('<meta[^>]+content=["\\x27]([^"\\x27]+)["\\x27][^>]*(?:property|name)=["\\x27]' + name + '["\\x27]', 'i'));
          return decodeHtml(first?.[1] || second?.[1] || '');
        };
        const h1 = plainText(pageHtml.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i)?.[0] || '');
        const title = (meta('og:title') || meta('twitter:title') || h1 ||
          plainText(pageHtml.match(/<title\b[^>]*>[\s\S]*?<\/title>/i)?.[0] || '') || page.title).slice(0, 300);
        const description = meta('og:description') || meta('description');
        const articleText = extractPublisherArticleText(pageHtml);
        const text = [description, articleText].filter(Boolean).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 9000);
        const images = extractNewscastStudioGalleryImages(pageHtml, page.url, title);
        return { page, title, text, images, status: 'full_text' as const };
      } catch {
        return { page, title: page.title, text: '', images: [] as NewscastStudioImageCandidate[], status: 'page_unavailable' as const };
      }
    }));

    for (const item of inspected) {
      for (const image of item.images || []) {
        if (result.images.length >= 8) break;
        if (!result.images.some(existing => existing.url === image.url)) result.images.push(image);
      }
      const combinedTitle = [item.title, item.page.title, item.page.snippet].join(' ');
      const hasProgrammeIdentity = titleMatches(combinedTitle + ' ' + item.text, titles);
      const titleHasDesignClaim = titleMatches(item.title, titles) && DESIGN_CONTEXT.test(item.title);
      const bodyHasDesignClaim = item.text.split(/(?<=[.!?؟])\s+|\n+/).some(sentence =>
        titleMatches(sentence, titles) && DESIGN_CONTEXT.test(sentence));
      const hasSubstantivePublisherText = item.text.length >= 160;
      if (item.status === 'full_text' && hasProgrammeIdentity && hasSubstantivePublisherText &&
          (titleHasDesignClaim || bodyHasDesignClaim) && DESIGN_CONTEXT.test(item.text)) {
        result.sources.push({
          title: item.title || item.page.title,
          url: item.page.url.href,
          excerpt: item.text.slice(0, 6500),
          sourceType: 'newscaststudio-direct',
          seasonLabel: '',
        });
      } else {
        result.reviewCandidates.push({
          title: item.title || item.page.title,
          url: item.page.url.href,
          snippet: (item.text || item.page.snippet).slice(0, 1800),
          reason: item.status === 'page_unavailable'
            ? 'صفحهٔ ناشر در این نوبت قابل دریافت نبود؛ نتیجهٔ دقیق NewscastStudio فقط برای بررسی دستی نگه داشته شد.'
            : 'صفحه دریافت شد، اما متن کافی و شاهد مستقیمِ مرتبط با طراحی دکور همین برنامه برای پذیرش خودکار وجود نداشت.',
          status: item.status === 'page_unavailable' ? 'page_unavailable' : 'needs_review',
        });
      }
    }
  } catch (error) {
    result.diagnostics.errors.push(error instanceof Error && error.name === 'TimeoutError'
      ? 'NEWSCASTSTUDIO_SEARCH_TIMEOUT' : 'NEWSCASTSTUDIO_SEARCH_FAILED');
  }

  // If every publisher-owned discovery endpoint is blocked, retain the exact
  // direct search URL for a human. This is not article evidence and is never auto-accepted.
  if (!result.sources.length && !result.reviewCandidates.length && result.diagnostics.errors.length) {
    result.reviewCandidates.push({
      title: primary + ' — جست‌وجوی مستقیم NewscastStudio',
      url: searchUrl,
      snippet: 'صفحهٔ جست‌وجوی مستقیم ناشر برای عبارت کامل برنامه؛ محتوای نتیجه از سمت Worker قابل دریافت نبود.',
      reason: 'درخواست مستقیم به مسیرهای جست‌وجوی NewscastStudio مسدود یا ناموفق شد. این پیوند فقط برای بازبینی دستی است و هیچ واقعیت دکوری از آن استخراج یا تأیید نشده است.',
      status: 'page_unavailable',
    });
  }

  result.diagnostics.accepted = result.sources.length;
  result.diagnostics.needsReview = result.reviewCandidates.length;
  return result;
}
