import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { extractPublisherArticleText } from '@/lib/publisher-content-extractor';
import { searchDecorResearchSources, storeNewscastStudioDirectGalleryImages } from '@/lib/research-provider-orchestrator';
import { searchNewscastStudioDecorText } from '@/lib/newscaststudio-decor-text-search';
import { fetchPublisherPage } from '@/lib/publisher-browser-fetch';

export const runtime = 'nodejs';

const SOURCES = [
  { name: 'NewscastStudio / SetStudio', domain: 'newscaststudio.com' },
  { name: 'The TV Room · Studio A', domain: 'studioa.thetvroom.com' },
  { name: 'TV Technology', domain: 'tvtechnology.com' },
  { name: 'TVS WorkHouse', domain: 'tvs.com.tr', domains: ['tvs.com.tr', 'tvsworkhouse.com'], directSearch: false },
  { name: 'Broadcast Design International', domain: 'bdistudio.net', domains: ['bdistudio.net', 'broadcastdesign.com'], directSearch: false },
  { name: 'Scena', domain: 'scenapro.com', directSearch: false },
  { name: 'Broadcast Management Group', domain: 'broadcastmgmt.com', directSearch: false },
  { name: 'SMODE', domain: 'smode.io', directSearch: false },
] as const;

function sourceMatchesHost(source: typeof SOURCES[number], hostname: string): boolean {
  const host = hostname.toLowerCase();
  const domains = 'domains' in source ? source.domains : [source.domain];
  return domains.some(domain => host === domain || host.endsWith('.' + domain));
}

type Candidate = { title: string; url: string; snippet: string };
type DecorImage = { url: string; sourceUrl: string; description: string; licenseStatus: 'unknown'; license: string };

function cleanText(value: string): string {
  return value.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(?:nav|footer|header|aside)\b[^>]*>[\s\S]*?<\/(?:nav|footer|header|aside)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/\[\[object Object\]\]|\bobject Object\b|ZXQKEEPTERM/gi, ' ')
    .replace(/\s+/g, ' ').trim();
}

function extractPublisherText(html: string): string {
  return extractPublisherArticleText(html)
    .replace(/\[\[object Object\]\]|\bobject Object\b|ZXQKEEPTERM/gi, ' ')
    .slice(0, 45000);
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase()
    .replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function decodeXml(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}


async function resolveImdbTitleAliases(imdbUrl: string, primaryTitle: string): Promise<string[]> {
  const aliases = [primaryTitle];
  const id = String(imdbUrl || '').match(/\btt\d+\b/i)?.[0];
  if (!id) return aliases;
  try {
    const response = await fetch('https://v2.sg.media-imdb.com/suggestion/t/' + encodeURIComponent(id) + '.json', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', Accept: 'application/json' },
      signal: AbortSignal.timeout(5000), cache: 'no-store',
    });
    if (response.ok) {
      const data: any = await response.json();
      const entry = Array.isArray(data?.d) ? data.d.find((item: any) => String(item?.id || '').toLowerCase() === id.toLowerCase()) : null;
      if (typeof entry?.l === 'string' && entry.l.trim()) aliases.push(entry.l.trim());
    }
  } catch { /* the form title remains the authoritative fallback */ }
  return [...new Set(aliases.map(value => value.replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, 3);
}

function matchesProgramIdentity(evidence: string, variants: string[]): boolean {
  const normalizedEvidence = normalize(evidence);
  return variants.some(variant => {
    const exactTitle = normalize(variant);
    return exactTitle.length >= 3 && normalizedEvidence.includes(exactTitle);
  });
}

function extractImages(html: string, pageUrl: string, title: string): DecorImage[] {
  const images: DecorImage[] = [];
  const seen = new Set<string>();
  const add = (raw: string, description: string) => {
    try {
      const url = new URL(raw, pageUrl);
      if (url.protocol !== 'https:' || seen.has(url.href) || /logo|icon|avatar|sprite|tracking|pixel/i.test(url.href)) return;
      seen.add(url.href);
      images.push({ url: url.href, sourceUrl: pageUrl, description: (description || title || 'تصویر پروژهٔ طراحی صحنه').slice(0, 500), licenseStatus: 'unknown', license: 'مجوز بازنشر از ناشر تأیید نشده است' });
    } catch {}
  };
  const og = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i);
  if (og?.[1]) add(og[1], title);
  for (const match of html.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
    const tag = match[0];
    const attr = (name: string) => tag.match(new RegExp('\\b' + name + '=["\\x27]([^"\\x27]+)["\\x27]', 'i'))?.[1] || '';
    const srcset = attr('data-srcset') || attr('srcset');
    const largestSrc = srcset.split(',').map(value => value.trim()).filter(Boolean).at(-1)?.split(/\s+/)[0] || '';
    const src = attr('data-original') || attr('data-large_image') || attr('data-lazy-src') || attr('data-src') || largestSrc || attr('src');
    if (!src || /(?:lazy_placeholder|placeholder|transparent|blank)\.(?:gif|png|jpe?g|webp)(?:[?#]|$)/i.test(src)) continue;
    const alt = attr('alt') || attr('title') || title;
    add(src, cleanText(alt));
    if (images.length >= 16) break;
  }
  return images.slice(0, 8);
}

function extractEvidenceFields(text: string) {
  const fields: Record<string, string> = {};
  const rules: Array<[string, RegExp, string]> = [
    ['spaceType', /\b(?:broadcast studio|television studio|tv studio|news studio|studio set)\b/i, 'استودیویی'],
    ['spaceType', /\b(?:theatre stage|theater stage|arena stage|live stage|concert stage)\b/i, 'صحنه‌ای'],
    ['spaceType', /\b(?:on location|real-world location|outdoor location)\b/i, 'محیط واقعی'],
    ['colorMood', /\b(?:warm palette|warm tones|amber palette)\b/i, 'گرم'],
    ['colorMood', /\b(?:cool palette|cool tones|blue palette)\b/i, 'سرد'],
    ['colorMood', /\b(?:neutral palette|neutral tones|monochrome palette)\b/i, 'خنثی'],
    ['colorMood', /\b(?:vibrant palette|colorful palette|multicolou?r palette)\b/i, 'رنگارنگ'],
    ['colorMood', /\b(?:dark palette|dark tones)\b/i, 'تیره'],
    ['colorMood', /\b(?:light palette|bright tones)\b/i, 'روشن'],
    ['viewers', /\b(?:live studio audience|studio audience|audience seating|with an audience|audience present)\b/i, 'با تماشاگر'],
    ['viewers', /\b(?:without an audience|no studio audience|without audience)\b/i, 'بدون تماشاگر'],
    ['size', /\b(?:large|spacious|expansive) studio\b/i, 'بزرگ/لوکس'],
    ['size', /\b(?:medium|standard-sized|mid-sized) studio\b/i, 'متوسط/استاندارد'],
    ['size', /\b(?:small|compact|intimate) studio\b/i, 'کوچک/اقتصادی'],
    ['layout', /\b(?:round table|circular seating|in the round)\b/i, 'دایره‌ای'],
    ['elements', /\b(?:host desk|presenter desk|anchor desk|news desk)\b/i, 'میز مجری'],
    ['elements', /\b(?:audience seating|audience risers|studio audience)\b/i, 'جایگاه تماشاگر'],
    ['elements', /\b(?:video wall|led wall|display panels|large led display)\b/i, 'نمایشگر تصویری'],
    ['elements', /\b(?:backdrop|set wall|scenic wall)\b/i, 'پس‌زمینهٔ صحنه'],
    ['elements', /\b(?:podium|lectern)\b/i, 'تریبون'],
    ['layout', /\b(?:u-shaped|horseshoe seating)\b/i, 'نعل‌اسبی'],
    ['layout', /\b(?:panel desk|host desk|news desk)\b/i, 'میزمحور'],
    ['materials', /\b(?:wooden|timber|oak) (?:set|panel|surface|furniture)\b/i, 'چوب'],
    ['materials', /\b(?:metallic|steel|aluminium) (?:frame|structure|surface)\b/i, 'فلز'],
    ['materials', /\b(?:glass|acrylic) (?:panel|surface|partition)\b/i, 'شیشه/پلکسی'],
    ['colors', /\b(?:blue|navy) (?:backdrop|palette|tones|lighting)\b/i, 'آبی'],
    ['colors', /\b(?:red|crimson) (?:backdrop|palette|tones|lighting)\b/i, 'قرمز'],
    ['colors', /\b(?:green|emerald) (?:backdrop|palette|tones|lighting)\b/i, 'سبز'],
    ['colors', /\b(?:gold|golden) (?:backdrop|palette|tones|lighting)\b/i, 'طلایی'],
    ['lighting', /\b(?:warm lighting|warm light|amber lighting)\b/i, 'گرم'],
    ['lighting', /\b(?:cool lighting|cool light|blue lighting)\b/i, 'سرد'],
    ['lighting', /\b(?:dramatic lighting|dramatic light)\b/i, 'دراماتیک'],
    ['effects', /\b(?:projection mapping|video wall|led wall|hologram)\b/i, 'دیجیتال/پروژکشن'],
    ['effects', /\b(?:moving set|kinetic set|mechanical stage)\b/i, 'حرکتی/مکانیکی'],
    ['effects', /\b(?:haze|fog|smoke effects)\b/i, 'مه و دود'],
    ['style', /\b(?:minimalist|minimal design)\b/i, 'مینیمال'],
    ['style', /\b(?:modern|contemporary design)\b/i, 'مدرن'],
    ['style', /\b(?:classical|traditional design)\b/i, 'کلاسیک/سنتی'],
  ];
  for (const [field, pattern, value] of rules) if (!fields[field] && pattern.test(text)) fields[field] = value;
  return fields;
}

export async function POST(request: NextRequest) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه دادهٔ مرکزی در دسترس نیست.' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'ابتدا وارد حساب شوید.' }, { status: 401 });
  if (user.role !== 'manager' && !(user.role === 'admin' && hasCentralPermission(user, 'edit_shows'))) {
    return NextResponse.json({ error: 'جست‌وجوی تخصصی دکور فقط برای مدیر و ادمین مجاز است.' }, { status: 403 });
  }

  let body: any;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'درخواست نامعتبر است.' }, { status: 400 }); }
  const showName = String(body?.showName || '').trim().slice(0, 180);
  const networkName = String(body?.networkName || '').trim().slice(0, 120);
  if (showName.length < 2) return NextResponse.json({ error: 'نام کامل برنامه در فرم وارد نشده است.' }, { status: 400 });

  const titleVariants = await resolveImdbTitleAliases(String(body?.imdbUrl || ''), showName);
  // Mirror Main: each paid provider gets its own key, cache namespace and request.
  // They run independently; a missing key, timeout or quota error never stops another provider.
  const failures: string[] = [];
  const candidateMap = new Map<string, { source: typeof SOURCES[number]; candidate: Candidate; provider: string }>();
  const allowedDomainQuery = [...new Set(SOURCES.flatMap(source => 'domains' in source ? source.domains : [source.domain]))].map(domain => 'site:' + domain).join(' OR ');
  const providerQueries = titleVariants.slice(0, 3).map(variant => {
    const exactTitle = '"' + variant.replace(/["<>]/g, ' ').slice(0, 180) + '"';
    const networkTerm = networkName ? '"' + networkName.replace(/["<>]/g, ' ').slice(0, 120) + '" OR ' : '';
    const designTerms = '(' + networkTerm + '"set design" OR "production design" OR "studio set" OR "stage design" OR scenography OR "set construction" OR "studio build" OR "lighting design" OR "LED wall" OR television)';
    return exactTitle + ' ' + designTerms + ' (' + allowedDomainQuery + ')';
  });
  const providerDiagnostics: Array<{ provider: string; configured: string[]; results: number; candidates: number; errors: string[]; cached: boolean }> = [];
  const newscastProviderCandidates: Array<{ title: string; url: string; snippet: string; provider: string }> = [];
  const providerJobs = await Promise.allSettled((['tavily', 'serper', 'firecrawl'] as const).map(async provider => ({
    provider,
    search: await searchDecorResearchSources(db, providerQueries, provider),
  })));
  for (let index = 0; index < providerJobs.length; index += 1) {
    const job = providerJobs[index];
    const provider = (['tavily', 'serper', 'firecrawl'] as const)[index];
    if (job.status === 'rejected') {
      const message = job.reason instanceof Error ? job.reason.message : String(job.reason || 'SEARCH_FAILED');
      const error = message.match(/(?:TAVILY|SERPER|FIRECRAWL)_[A-Z0-9_]+/)?.[0] || 'PROVIDER_REQUEST_FAILED';
      providerDiagnostics.push({ provider, configured: [], results: 0, candidates: 0, errors: [error], cached: false });
      failures.push(provider + ': ' + error);
      continue;
    }
    const { search } = job.value;
    const providerErrors = Array.isArray(search.providerErrors) ? search.providerErrors : [];
    let acceptedCandidates = 0;
    for (const item of search.items || []) {
      try {
        const url = new URL(item.url);
        const source = SOURCES.find(entry => url.protocol === 'https:' &&
          sourceMatchesHost(entry, url.hostname));
        if (!source) continue;
        const candidate = {
          title: String(item.title || '').trim().slice(0, 300),
          url: url.href,
          snippet: String(item.content || item.snippet || '').trim().slice(0, 6000),
        };
        if (!candidate.title) continue;
        if (source.domain === 'newscaststudio.com') {
          if (!newscastProviderCandidates.some(existing => existing.url === candidate.url)) {
            newscastProviderCandidates.push({ ...candidate, provider });
          }
          continue; // NewscastStudio pages are inspected through its bounded Browser Run lane below.
        }
        const canonical = url.href.replace(/\/$/, '');
        if (!candidateMap.has(canonical)) {
          candidateMap.set(canonical, { source, candidate, provider });
          acceptedCandidates += 1;
        }
      } catch { /* malformed provider result */ }
    }
    providerDiagnostics.push({
      provider,
      configured: Array.isArray(search.configuredProviders) ? search.configuredProviders : [],
      results: Array.isArray(search.items) ? search.items.length : 0,
      candidates: acceptedCandidates,
      errors: providerErrors,
      cached: !!search.cached,
    });
    failures.push(provider + ': ' + ((search.items || []).length ? (search.items || []).length + ' نتیجه، ' + acceptedCandidates + ' نامزد تخصصی' : providerErrors.join(', ') || 'بدون نتیجه'));
  }

  const searchDirectSite = async (source: typeof SOURCES[number], title: string) => {
    const encoded = encodeURIComponent(title);
    const endpoints = source.domain === 'tvtechnology.com'
      ? [
          'https://www.tvtechnology.com/search?search=' + encoded,
          'https://www.tvtechnology.com/search?q=' + encoded,
        ]
      : [
          'https://' + source.domain + '/?s=' + encoded,
          'https://' + source.domain + '/wp-json/wp/v2/search?search=' + encoded + '&per_page=20',
          'https://' + source.domain + '/?s=' + encoded + '&feed=rss2',
        ];
    const items: Candidate[] = [];
    const seen = new Set<string>();
    const add = (titleText: string, rawUrl: string, snippet: string) => {
      if (!rawUrl || !titleText) return;
      try {
        const url = new URL(rawUrl, 'https://' + source.domain + '/');
        if (url.protocol !== 'https:' || !sourceMatchesHost(source, url.hostname) ||
            /\.(?:jpe?g|png|webp|gif|pdf)(?:$|\?)/i.test(url.pathname)) return;
        url.hash = '';
        for (const key of [...url.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
        if (!matchesProgramIdentity([titleText, snippet, url.pathname].join(' '), titleVariants)) return;
        if (seen.has(url.href)) return;
        seen.add(url.href);
        items.push({ title: cleanText(titleText).slice(0, 300), url: url.href, snippet: cleanText(snippet).slice(0, 1200) });
      } catch { /* malformed publisher search result */ }
    };
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/json',
      'Accept-Language': 'en-US,en;q=0.9',
    };
    const errors: string[] = [];
    for (const endpoint of endpoints) {
      try {
        const response = await fetchPublisherPage(endpoint, { headers, signal: AbortSignal.timeout(7000), cache: 'no-store', redirect: 'follow' });
        if (!response.ok) { errors.push('HTTP_' + response.status); continue; }
        const finalUrl = new URL(response.url || endpoint);
        if (finalUrl.protocol !== 'https:' || !sourceMatchesHost(source, finalUrl.hostname)) {
          errors.push('SEARCH_REDIRECT_OUTSIDE_SOURCE');
          continue;
        }
        const raw = await response.text();
        if (/application\/json/i.test(response.headers.get('content-type') || '') || raw.trim().startsWith('[')) {
          try {
            const rows = JSON.parse(raw);
            for (const row of Array.isArray(rows) ? rows : []) {
              const titleText = typeof row?.title === 'string' ? row.title : String(row?.title?.rendered || '');
              add(titleText, String(row?.url || row?.link || ''), String(row?.excerpt?.rendered || row?.description || ''));
            }
          } catch { errors.push('INVALID_SEARCH_JSON'); }
        } else if (/<item\b/i.test(raw)) {
          for (const match of raw.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
            const item = match[1] || '';
            const readTag = (name: string) => item.match(new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'i'))?.[1] || '';
            const titleText = cleanText(readTag('title').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
            const rawLink = cleanText(readTag('link') || readTag('guid'));
            const snippet = cleanText(readTag('description') + ' ' + readTag('content:encoded'));
            if (titleText && rawLink) add(titleText, rawLink, snippet);
            if (items.length >= 24) break;
          }
        } else {
          const html = raw.slice(0, 1_800_000);
          for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]{0,9000}?)<\/a>/gi)) {
            const tag = '<a ' + match[1] + '>';
            const href = tag.match(/\bhref=[\"']([^\"']+)[\"']/i)?.[1] || '';
            const anchorText = cleanText(match[2].replace(/<img\b[^>]*>/gi, ' '));
            if (href && anchorText) add(anchorText, href, anchorText);
            if (items.length >= 24) break;
          }
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.name : 'SEARCH_FAILED');
      }
    }
    return { items: items.slice(0, 20), errors, searchUrl: endpoints[0] };
  };
  const directSources = SOURCES.filter(source => source.domain !== 'newscaststudio.com' && (!('directSearch' in source) || source.directSearch !== false));
  const directJobs = await Promise.allSettled(directSources.map(async source => ({
    source,
    search: await searchDirectSite(source, titleVariants[0] || showName),
  })));
  for (let index = 0; index < directJobs.length; index += 1) {
    const job = directJobs[index];
    const source = directSources[index];
    if (job.status === 'rejected') {
      const error = job.reason;
      failures.push(source.name + ': ' + (error instanceof Error ? error.message.slice(0, 120) : 'SEARCH_FAILED'));
      continue;
    }
    const { search } = job.value;
    failures.push(source.name + ': ' + (search.items.length ? search.items.length + ' نامزد' : search.errors.join(', ') || 'بدون نتیجه'));
    for (const item of search.items) {
      const canonical = item.url.replace(/\/$/, '');
      if (!candidateMap.has(canonical)) {
        candidateMap.set(canonical, { source, candidate: item, provider: 'direct-site-search' });
      }
    }
  }

  const designPattern = /\b(set design|broadcast set|studio set|stage design|production design|set construction|set build|set tour|set gallery|scenography|lighting design|set decoration|television studio|news studio|filming location)\b|دکور|طراحی صحنه|طراحی تولید|محل فیلمبرداری/iu;
  const detailPattern = /\b(led wall|video wall|host desk|news desk|audience seating|podium|backdrop|set piece|set pieces|round table|camera layout|lighting rig|floor plan|set build|fabrication|built for|constructed for|stage platform|projection mapping|moving set|kinetic set)\b|میز مجری|میز گرد|دیوار تصویر|جایگاه تماشاگر|چیدمان دوربین|نورپردازی صحنه|ساخت دکور|سکوی صحنه/iu;
  const preliminary = [...candidateMap.values()].map(item => {
    const titleMatch = matchesProgramIdentity(item.candidate.title, titleVariants);
    const snippetMatch = matchesProgramIdentity(item.candidate.snippet, titleVariants);
    const titleDesign = designPattern.test(item.candidate.title);
    const snippetDesign = designPattern.test(item.candidate.snippet);
    const titleDetail = detailPattern.test(item.candidate.title);
    const snippetDetail = detailPattern.test(item.candidate.snippet);
    const score = (titleMatch ? 10 : 0) + (snippetMatch ? 3 : 0)
      + (titleDesign ? 5 : 0) + (snippetDesign ? 2 : 0)
      + (titleDetail ? 3 : 0) + (snippetDetail ? 1 : 0)
      + (item.source.domain === 'newscaststudio.com' ? 3 : 0);
    return { ...item, preliminaryScore: score };
  }).filter(item => item.preliminaryScore > 0)
    .sort((a, b) => b.preliminaryScore - a.preliminaryScore)
    .slice(0, 18);

  const inspected = await Promise.allSettled(preliminary.map(async item => {
    const page = await fetchPublisherPage(item.candidate.url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', Accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(9000), cache: 'no-store', redirect: 'follow',
    });
    if (!page.ok) return null;
    const finalUrl = new URL(page.url || item.candidate.url);
    if (finalUrl.protocol !== 'https:' || !sourceMatchesHost(item.source, finalUrl.hostname)) return null;
    const html = (await page.text()).slice(0, 1_500_000);
    const pageTitle = cleanText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || item.candidate.title).slice(0, 300);
    const text = extractPublisherText(html);
    const identityTitle = matchesProgramIdentity(pageTitle + ' ' + item.candidate.title, titleVariants);
    const identityBody = matchesProgramIdentity(text, titleVariants);
    const identitySnippet = matchesProgramIdentity(item.candidate.snippet, titleVariants);
    const hasProgramIdentity = identityTitle || identityBody || identitySnippet;
    const titleDesign = designPattern.test(pageTitle + ' ' + item.candidate.title);
    const bodyDesign = designPattern.test(text);
    const snippetDesign = designPattern.test(item.candidate.snippet);
    const titleDetail = detailPattern.test(pageTitle + ' ' + item.candidate.title);
    const bodyDetail = detailPattern.test(text);
    const snippetDetail = detailPattern.test(item.candidate.snippet);

    // The programme and the physical-set claim must be linked in the same
    // headline or sentence. Global page-wide booleans can otherwise combine
    // an unrelated biography with a generic studio-design paragraph.
    const directDesignClaim = /\b(?:set|studio|stage|soundstage|scenic|production)\b[^.!?؟;]{0,100}\b(?:design|designer|decoration|decorator|construction|build|gallery|tour|reveal|lighting|layout|expansion|expanded|enlarged|features?|includes?|unveiled|redesigned|built|constructed|renovated)\b|\b(?:design|designer|decoration|decorator|construction|build|gallery|tour|reveal|lighting|layout|expansion|expanded|enlarged|features?|includes?|unveiled|redesigned|built|constructed|renovated)\b[^.!?؟;]{0,100}\b(?:set|studio|stage|soundstage|scenic|production)\b/i;
    const directTitleEvidence = identityTitle && directDesignClaim.test(pageTitle + ' ' + item.candidate.title);
    const pageSentences = text.replace(/([.!?؟;])\s+(?=[\p{L}\p{N}])/gu, '$1\n')
      .split(/\n+/).map(value => value.trim()).filter(Boolean);
    const directBodySentenceIndex = pageSentences.findIndex(sentence =>
      matchesProgramIdentity(sentence, titleVariants) && directDesignClaim.test(sentence));
    const directBodyEvidence = directBodySentenceIndex >= 0;
    const evidenceWindow = directBodyEvidence
      ? pageSentences.slice(Math.max(0, directBodySentenceIndex - 1), Math.min(pageSentences.length, directBodySentenceIndex + 2))
      : [];
    const localEvidence = evidenceWindow.join('\n');
    const namedProductionCredit = /\b(?:designed by|design by|production designer|set designer|scenic designer|art director|fabricated by|built by)\b/i.test(localEvidence);
    const hasConcreteDetail = detailPattern.test(localEvidence);
    const hasDesignContext = directTitleEvidence || directBodyEvidence;
    const score = (identityTitle ? 12 : 0) + (identityBody ? 5 : 0) + (identitySnippet ? 2 : 0)
      + (titleDesign ? 6 : 0) + (bodyDesign ? 3 : 0) + (snippetDesign ? 2 : 0)
      + (titleDetail ? 4 : 0) + (bodyDetail ? 2 : 0) + (snippetDetail ? 1 : 0)
      + (directTitleEvidence ? 30 : 0) + (directBodyEvidence ? 20 : 0)
      + (item.source.domain === 'newscaststudio.com' ? 3 : 0);
    const accepted = directTitleEvidence || (directBodyEvidence && (namedProductionCredit || hasConcreteDetail));
    const images = hasProgramIdentity ? extractImages(html, finalUrl.href, pageTitle) : [];
    const fields = accepted ? extractEvidenceFields(text + ' ' + item.candidate.snippet) : {};
    return {
      ...item, title: pageTitle || item.candidate.title, url: finalUrl.href,
      excerpt: text, fields, images, score, accepted, hasProgramIdentity,
      hasDesignContext, hasConcreteDetail,
    };
  }));
  const rows = inspected.flatMap(job => job.status === 'fulfilled' && job.value ? [job.value] : []);
  // Keep exact-programme provider hits available for manual review when a
  // publisher blocks automated extraction; never treat snippets as confirmed facts.
  const inspectedUrls = new Set(rows.flatMap(row => [row.url, row.candidate.url]));
  const providerFallbackReviewRows = [...candidateMap.values()]
    .filter(item => !inspectedUrls.has(item.candidate.url) &&
      matchesProgramIdentity(item.candidate.title + ' ' + item.candidate.snippet, titleVariants) &&
      (designPattern.test(item.candidate.title) || designPattern.test(item.candidate.snippet)))
    .map(item => ({
      source: item.source,
      candidate: item.candidate,
      provider: item.provider,
      title: item.candidate.title,
      url: item.candidate.url,
      excerpt: item.candidate.snippet,
      fields: {},
      images: [],
      score: 14,
      accepted: false,
      hasProgramIdentity: true,
      hasDesignContext: false,
      hasConcreteDetail: false,
      reviewReason: 'نتیجهٔ جست‌وجو نام برنامه و موضوع طراحی صحنه را نشان می‌دهد، اما صفحهٔ ناشر قابل استخراج نبود؛ فقط برای بررسی دستی حفظ شده است.',
    }));
  // Always run the key-free publisher lane independently of Tavily/Serper/Firecrawl.
  const newscastDirectResult = await searchNewscastStudioDecorText(titleVariants).catch(error => {
    console.warn('[decor-specialist] NewscastStudio direct text search unavailable', error instanceof Error ? error.name : 'SEARCH_FAILED');
    return {
      sources: [],
      reviewCandidates: [],
      images: [],
      diagnostics: {
        configured: true as const, provider: 'newscaststudio-direct' as const,
        searchUrl: 'https://www.newscaststudio.com/?s=' + encodeURIComponent(showName),
        searchSucceeded: false, candidates: 0, pagesInspected: 0, accepted: 0, needsReview: 0,
        errors: [error instanceof Error && error.name === 'TimeoutError' ? 'NEWSCASTSTUDIO_SEARCH_TIMEOUT' : 'NEWSCASTSTUDIO_SEARCH_FAILED'],
      },
    };
  });
  const newscastAcceptedRows = newscastDirectResult.sources.map(source => ({
    source: SOURCES[0],
    candidate: { title: source.title, url: source.url, snippet: source.excerpt.slice(0, 1800) },
    provider: 'newscaststudio-direct',
    title: source.title,
    url: source.url,
    excerpt: source.excerpt,
    fields: extractEvidenceFields(source.excerpt),
    images: [],
    score: 60,
    accepted: true,
    hasProgramIdentity: true,
    hasDesignContext: true,
    hasConcreteDetail: /\b(?:led wall|video wall|host desk|audience seating|fabrication|built for|constructed for|stage platform|projection mapping)\b/i.test(source.excerpt),
  }));
  const newscastReviewRows = newscastDirectResult.reviewCandidates.map(candidate => ({
    source: SOURCES[0],
    candidate: { title: candidate.title, url: candidate.url, snippet: candidate.snippet },
    provider: 'newscaststudio-direct',
    title: candidate.title,
    url: candidate.url,
    excerpt: candidate.snippet,
    fields: {},
    images: [],
    score: 18,
    accepted: false,
    hasProgramIdentity: true,
    hasDesignContext: false,
    hasConcreteDetail: false,
    reviewReason: candidate.reason,
  }));
  const newscastProviderReviewRows = newscastProviderCandidates
    .filter(candidate => !newscastDirectResult.sources.some(source => source.url === candidate.url) &&
      matchesProgramIdentity(candidate.title, titleVariants) &&
      !/\/(?:tag|category|author)\//i.test(new URL(candidate.url).pathname) &&
      (/^\/setstudio\//i.test(new URL(candidate.url).pathname) || designPattern.test(candidate.title)))
    .map(candidate => ({
      source: SOURCES[0],
      candidate,
      provider: candidate.provider,
      title: candidate.title,
      url: candidate.url,
      excerpt: candidate.snippet,
      fields: {},
      images: [],
      score: 16,
      accepted: false,
      hasProgramIdentity: true,
      hasDesignContext: false,
      hasConcreteDetail: false,
      reviewReason: 'این نشانی از نتیجهٔ مستقل ' + candidate.provider + ' آمده است؛ صفحهٔ ناشر هنوز با مسیر مستقیم بررسی و تأیید نشده و فقط برای بازبینی دستی نگه داشته شده است.',
    }));
  const allRows = [...rows, ...newscastAcceptedRows];
  const directPublisherFallbackReviews = directJobs.flatMap(job => {
    if (job.status !== 'fulfilled') return [];
    const { source, search } = job.value;
    if (rows.some(row => row.source.domain === source.domain)) return [];
    return [{
      source: source.name,
      title: 'جست‌وجوی مستقیم در ' + source.name,
      url: search.searchUrl,
      provider: 'direct-site-search',
      reason: search.items.length
        ? 'نتیجه پیدا شد اما صفحهٔ اصلی برای بررسی از سرور قابل دریافت نبود؛ لینک جست‌وجوی همان سایت برای بررسی دستی نگه داشته شد.'
        : 'از مسیر جست‌وجوی مستقیم سرور نتیجه‌ای دریافت نشد؛ صفحهٔ جست‌وجوی خود سایت برای بررسی دستی نگه داشته شد.',
    }];
  });
  console.info('[decor-specialist] source_search_results', {
    programmeTitleLength: showName.length,
    providers: providerDiagnostics,
    directPublishers: directJobs.map((job, index) => job.status === 'fulfilled'
      ? { domain: directSources[index].domain, candidates: job.value.search.items.length, errors: job.value.search.errors.slice(0, 3) }
      : { domain: directSources[index].domain, candidates: 0, errors: ['SEARCH_REJECTED'] }),
    newscastStudio: newscastDirectResult.diagnostics,
    uniqueCandidates: candidateMap.size,
    inspectedPages: rows.length,
  });
  const acceptedRows = [...allRows.filter(row => row.accepted), ...newscastAcceptedRows.filter(row => !allRows.some(existing => existing.url === row.url))]
    .sort((a, b) => b.score - a.score);
  const reviewRows = [...rows.filter(row => !row.accepted && row.hasProgramIdentity), ...providerFallbackReviewRows, ...newscastReviewRows, ...newscastProviderReviewRows]
    .sort((a, b) => b.score - a.score);
  // Text and gallery extraction share the same publisher HTML, so the direct
  // NewscastStudio lane stays within two Browser Run requests per specialist run.
  const newscastGalleryImages = (newscastDirectResult.images || []).slice(0, 8);
  if (newscastGalleryImages.length) {
    await storeNewscastStudioDirectGalleryImages(db, titleVariants, newscastGalleryImages);
  }
  const allImages = [...rows.filter(row => row.accepted && row.hasProgramIdentity && row.hasDesignContext &&
      matchesProgramIdentity(row.title, titleVariants)).flatMap(row => row.images.map(image => ({
      ...image,
      sourceUrl: row.url,
      source: row.source.name,
    }))), ...newscastGalleryImages.map(image => ({
      url: image.url,
      sourceUrl: image.sourceUrl,
      description: image.description,
      source: 'NewscastStudio / SetStudio',
      licenseStatus: image.licenseStatus,
      license: image.license,
    }))].filter((image, index, all) =>
      all.findIndex(candidate => candidate.url === image.url) === index
    ).slice(0, 8);
  console.info('[decor-specialist] completed', {
    acceptedPages: acceptedRows.length,
    manualReviewPages: reviewRows.length,
    imageCandidates: allImages.length,
    newscastStudioGalleryImages: newscastGalleryImages.length,
  });
  if (acceptedRows.length) {
    const best = acceptedRows[0];
    return NextResponse.json({
      found: true,
      reviewRequired: !best.hasDesignContext || !best.hasConcreteDetail,
      evidence: {
        hasProgramIdentity: best.hasProgramIdentity,
        hasDesignContext: best.hasDesignContext,
        hasConcreteDetail: best.hasConcreteDetail,
      },
      source: best.source.name, domain: best.source.domain, title: best.title,
      url: best.url, excerpt: best.excerpt, fields: best.fields, images: allImages,
      provider: best.provider,
      alternatives: acceptedRows.slice(1, 4).map(row => ({
        source: row.source.name, title: row.title, url: row.url, excerpt: row.excerpt.slice(0, 1800), provider: row.provider,
        reviewRequired: !row.hasDesignContext || !row.hasConcreteDetail, score: row.score,
      })),
      reviewCandidates: [...reviewRows.slice(0, 8).map(row => ({
        source: row.source.name, title: row.title, url: row.url, excerpt: row.excerpt.slice(0, 1800), provider: row.provider,
        reason: (row as any).reviewReason || 'نام برنامه دیده شد، اما نشانهٔ کافی از طراحی صحنه در متن صفحه پیدا نشد؛ برای بررسی دستی نگه داشته شد.',
      })), ...directPublisherFallbackReviews].slice(0, 8),
      providerDiagnostics,
      directPublisher: newscastDirectResult.diagnostics,
      failures: failures.slice(0, 8),
      note: 'Tavily، Serper و Firecrawl با کلید و سهمیهٔ مستقل اجرا شدند؛ NewscastStudio نیز جداگانه و بدون کلید از مسیر مستقیم ناشر بررسی شد. نامزدهای ناقص برای بازبینی دستی حفظ می‌شوند و هیچ فیلدی بدون شواهد صریح تکمیل نمی‌شود.',
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  }
  return NextResponse.json({
    found: false, source: null, fields: {}, images: allImages,
    reviewCandidates: [...reviewRows.slice(0, 12).map(row => ({
      source: row.source.name, title: row.title, url: row.url, excerpt: row.excerpt.slice(0, 1800), provider: row.provider,
      reason: (row as any).reviewReason || 'نام برنامه در صفحه پیدا شد، اما ارتباط دکور به‌اندازهٔ کافی روشن نیست؛ برای بررسی انسانی حفظ شد.',
    })), ...directPublisherFallbackReviews].slice(0, 12),
    error: reviewRows.length
      ? 'منبع قطعی دکور پیدا نشد؛ اما صفحات مرتبط با نام برنامه برای بررسی دستی حفظ شدند.'
      : 'در منابع تخصصی صفحه‌ای با تطبیق نام برنامه و شواهد کافی طراحی صحنه پیدا نشد.',
    providerDiagnostics,
    directPublisher: newscastDirectResult.diagnostics,
    failures: failures.slice(0, 8),
  }, { status: 200, headers: { 'Cache-Control': 'no-store, private' } });

}
