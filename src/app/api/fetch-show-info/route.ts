import { NextRequest, NextResponse } from 'next/server';
import { gatePermissionAny } from '@/lib/server-auth';
import { fixZwnj } from '@/lib/persian-text';
import { inferProgramStructure } from '@/lib/program-structure';
import { translateWithGoogle } from '@/lib/translation-fallback';
import { searchDecorImagesWithTavily } from '@/lib/research-provider-orchestrator';
export const runtime = 'nodejs';
const OMDB_API_KEY = process.env.OMDB_API_KEY || 'thewdb';
const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';
// Realistic desktop UA for arbitrary public pages — many sites 403 unknown bots.
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** Reject hostnames that point at private / loopback / reserved addresses (SSRF guard). */
function isPrivateOrReservedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === 'metadata.google.internal' || h === 'metadata' || h === '169.254.169.254') return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  if (h === '::1' || h === '::' || h.startsWith('fe80') || h.startsWith('fc') || h.startsWith('fd')) return true;
  return false;
}

const PERSIAN_RE = /[\u0600-\u06FF]/;

/**
 * The archive is Persian-only by policy ("تمام توضیحات توی برنامه باید فارسی
 * باشه"): every description shown in the app must be in Persian. The metadata
 * sources (OMDb, English Wikipedia, generic og:description pages) usually
 * hand back English text, so translate any non-Persian description BEFORE it
 * reaches the editor form. Failure is non-fatal — the original text is kept
 * and the form's «ترجمه به فارسی» button remains as the manual fallback.
 */

function protectProgrammeTitle(source: string, title: string) {
  let text = source;
  const replacements: Array<{ token: string; value: string }> = [];
  const protectText = (value: string) => {
    if (!value || !text.toLocaleLowerCase().includes(value.toLocaleLowerCase())) return;
    const token = 'ZXQKEEPTERM' + replacements.length + 'ZXQ';
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escaped, 'gi'), token);
    replacements.push({ token, value });
  };
  const cleanTitle = String(title || '').trim();
  if (cleanTitle.length >= 3) {
    const titleCore = cleanTitle.replace(/\s*\([^)]*\)\s*$/, '').trim();
    [...new Set([cleanTitle, titleCore])].sort((a, b) => b.length - a.length).forEach(protectText);
  }
  const glossary: Array<[RegExp, string]> = [
    [/\blate[- ]night talk show\b/gi, 'برنامهٔ گفت‌وگومحور آخر شب'],
    [/\btalk show\b/gi, 'برنامهٔ گفت‌وگومحور'],
    [/\bguest hosts?\b/gi, 'مجری مهمان'],
    [/\bguest hosting duties\b/gi, 'وظایف اجرای مهمان'],
    [/\blongest-running\b/gi, 'دارای طولانی‌ترین سابقهٔ پخش'],
  ];
  for (const [pattern, value] of glossary) {
    if (!new RegExp(pattern.source, 'i').test(text)) continue;
    const token = 'ZXQKEEPTERM' + replacements.length + 'ZXQ';
    text = text.replace(pattern, token);
    replacements.push({ token, value });
  }
  return {
    text,
    restore: (value: string) => replacements.reduce(
      (result, item) => result.split(item.token).join(item.value),
      value,
    ),
  };
}
async function ensurePersianDescription(info: Record<string, any>): Promise<void> {
  const description = typeof info?.description === 'string' ? info.description.trim() : '';
  if (!description || PERSIAN_RE.test(description)) return;
  const protectedInput = protectProgrammeTitle(description, String(info.title || ''));
  try {
    const translated = await translateWithGoogle(protectedInput.text);
    if (translated && PERSIAN_RE.test(translated)) {
      info.description = fixZwnj(protectedInput.restore(translated.trim()));
      info.descriptionAutoTranslated = true;
      info.descriptionTranslationProvider = 'google-translate';
      return;
    }
  } catch {
    // Google Translate is the only approved translator; keep the original below.
  }
  info.descriptionTranslationError = 'google_translate_unavailable';
}

const OFFICIAL_PROGRAM_IMAGE_FALLBACKS_BY_TITLE: Record<string, string> = {
  ayuready: 'https://www.fujitv.co.jp/bangumi/basic/logo/img/702000020.gif',
};

function decodeHtml(s: string): string {
  return s.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'");
}

function stripWikipediaMarkup(value: string): string {
  return decodeHtml(String(value || '')
    .replace(/<ref\b[^>]*>[\s\S]*?<\/ref>/gi, ' ')
    .replace(/<ref\b[^/]*\/>/gi, ' ')
    .replace(/\{\{[^{}]*\}\}/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[https?:\/\/[^ ]+ ([^\]]+)\]/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/'{2,}/g, '')
    .replace(/\s+/g, ' ')
    .trim());
}

function extractWikipediaInfoboxFormat(wikitext: string): string {
  const aliases = /^(?:format|formats|programme\s*format|program\s*format|broadcast\s*format|فرمت|قالب)$/i;
  // Inspect top-level parameters only, so nested list/citation templates do not
  // truncate the value before the next infobox field.
  for (let start = wikitext.indexOf('{{'); start >= 0; start = wikitext.indexOf('{{', start + 2)) {
    let depth = 1;
    let cursor = start + 2;
    let segmentStart = cursor;
    const parameters: string[] = [];
    let templateEnd = -1;
    while (cursor < wikitext.length) {
      if (wikitext.startsWith('{{', cursor)) {
        depth++;
        cursor += 2;
        continue;
      }
      if (wikitext.startsWith('}}', cursor)) {
        depth--;
        if (depth === 0) {
          if (segmentStart < cursor) parameters.push(wikitext.slice(segmentStart, cursor));
          templateEnd = cursor + 2;
          break;
        }
        cursor += 2;
        continue;
      }
      if (wikitext[cursor] === '|' && depth === 1) {
        if (segmentStart < cursor) parameters.push(wikitext.slice(segmentStart, cursor));
        segmentStart = cursor + 1;
      }
      cursor++;
    }
    if (templateEnd < 0 || parameters.length === 0) continue;
    const templateHeader = parameters.shift()!.trim();
    if (!/^infobox(?:\s|$)/i.test(templateHeader)) continue;
    for (const parameter of parameters) {
      const equals = parameter.indexOf('=');
      if (equals < 0) continue;
      const key = parameter.slice(0, equals).replace(/<!--([\s\S]*?)-->/g, '').trim();
      if (!aliases.test(key)) continue;
      const value = stripWikipediaMarkup(parameter.slice(equals + 1));
      if (value) return value.slice(0, 700);
    }
  }
  return '';
}

async function fetchWikipediaInfoboxProgramType(lang: string, pageTitle: string): Promise<string> {
  try {
    const endpoint = `https://${lang}.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&titles=${encodeURIComponent(pageTitle)}&format=json&formatversion=2`;
    const response = await fetchRetry(endpoint, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1);
    if (!response?.ok) return '';
    const data = await response.json();
    const page = Array.isArray(data?.query?.pages) ? data.query.pages[0] : Object.values(data?.query?.pages || {})[0] as any;
    const revision = page?.revisions?.[0];
    const wikitext = typeof revision?.slots?.main?.content === 'string'
      ? revision.slots.main.content
      : typeof revision?.slots?.main?.['*'] === 'string'
        ? revision.slots.main['*']
        : typeof revision?.['*'] === 'string' ? revision['*'] : '';
    if (!wikitext) return '';
    for (let start = wikitext.indexOf('{{'); start >= 0; start = wikitext.indexOf('{{', start + 2)) {
      let depth = 1, cursor = start + 2, segmentStart = cursor;
      const parameters: string[] = [];
      while (cursor < wikitext.length) {
        if (wikitext.startsWith('{{', cursor)) { depth++; cursor += 2; continue; }
        if (wikitext.startsWith('}}', cursor)) {
          depth--;
          if (depth === 0) { if (segmentStart < cursor) parameters.push(wikitext.slice(segmentStart, cursor)); break; }
          cursor += 2; continue;
        }
        if (wikitext[cursor] === '|' && depth === 1) {
          if (segmentStart < cursor) parameters.push(wikitext.slice(segmentStart, cursor));
          segmentStart = cursor + 1;
        }
        cursor++;
      }
      if (!parameters.length || !/^infobox(?:\\s|$)/i.test(parameters.shift()!.trim())) continue;
      for (const parameter of parameters) {
        const equals = parameter.indexOf('=');
        if (equals < 0) continue;
        const key = parameter.slice(0, equals).replace(/<!--([\\s\\S]*?)-->/g, '').trim();
        if (!/^(?:type|show\\s*type|programme\\s*type|program\\s*type|genre|kind|گونه|نوع(?:\\s*برنامه)?)$/i.test(key)) continue;
        const value = stripWikipediaMarkup(parameter.slice(equals + 1));
        if (value) return value.slice(0, 400);
      }
    }
  } catch { /* optional classification evidence */ }
  return '';
}

async function fetchWikipediaFormat(lang: string, pageTitle: string): Promise<string> {
  try {
    const endpoint = `https://${lang}.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&titles=${encodeURIComponent(pageTitle)}&format=json&formatversion=2`;
    const response = await fetchRetry(endpoint, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1);
    if (!response?.ok) return '';
    const data = await response.json();
    const page = Array.isArray(data?.query?.pages) ? data.query.pages[0] : Object.values(data?.query?.pages || {})[0] as any;
    const revision = page?.revisions?.[0];
    const wikitext = typeof revision?.slots?.main?.content === 'string'
      ? revision.slots.main.content
      : typeof revision?.slots?.main?.['*'] === 'string'
        ? revision.slots.main['*']
        : typeof revision?.['*'] === 'string' ? revision['*'] : '';
    if (!wikitext) return '';
    return extractWikipediaInfoboxFormat(wikitext);
  } catch {
    return '';
  }
}

/**
 * Return the complete lead section from Wikipedia, not the short REST summary.
 * The summary endpoint often exposes only the first paragraph; the extracts
 * API with exintro=1 includes all paragraphs before the first section heading.
 */
async function fetchWikipediaIntro(lang: string, pageTitle: string): Promise<string> {
  try {
    const endpoint = `https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&exsectionformat=plain&titles=${encodeURIComponent(pageTitle)}&format=json&formatversion=2`;
    const response = await fetchRetry(endpoint, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1);
    if (!response?.ok) return '';
    const data = await response.json();
    const page = Array.isArray(data?.query?.pages) ? data.query.pages[0] : Object.values(data?.query?.pages || {})[0] as any;
    const extract = typeof page?.extract === 'string' ? page.extract : '';
    return extract
      .replace(/\\r\\n?/g, '\\n')
      .replace(/[ \\t]+\\n/g, '\\n')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim()
      .slice(0, 5000);
  } catch {
    return '';
  }
}


/** Fetch a named article section (for example, Wikipedia's "Format" section). */
async function fetchWikipediaSectionText(lang: string, pageTitle: string, acceptedTitles: string[]): Promise<string> {
  try {
    const sectionsUrl = `https://${lang}.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(pageTitle)}&prop=sections&format=json&formatversion=2`;
    const sectionsResponse = await fetchRetry(sectionsUrl, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1);
    if (!sectionsResponse?.ok) return '';
    const sectionsData = await sectionsResponse.json();
    const sections = Array.isArray(sectionsData?.parse?.sections) ? sectionsData.parse.sections : [];
    const accepted = new Set(acceptedTitles.map(value => value.trim().toLocaleLowerCase()));
    const section = sections.find((item: any) => accepted.has(String(item?.line || '').trim().toLocaleLowerCase()));
    if (!section || section.index === undefined) return '';

    const contentUrl = `https://${lang}.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(pageTitle)}&section=${encodeURIComponent(String(section.index))}&prop=wikitext&format=json&formatversion=2`;
    const contentResponse = await fetchRetry(contentUrl, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1);
    if (!contentResponse?.ok) return '';
    const contentData = await contentResponse.json();
    const wikitext = typeof contentData?.parse?.wikitext === 'string'
      ? contentData.parse.wikitext
      : typeof contentData?.parse?.wikitext?.['*'] === 'string' ? contentData.parse.wikitext['*'] : '';
    if (!wikitext) return '';
    return wikitext
      .split(/\\n\\s*\\n/)
      .map((paragraph: string) => stripWikipediaMarkup(paragraph))
      .filter(Boolean)
      .join('\\n\\n')
      .trim()
      .slice(0, 5000);
  } catch {
    return '';
  }
}

function cleanQuery(s: string): string {
  return (s||'').replace(/[?!]+$/,'').replace(/\(.*?\)/g,' ').replace(/[–—-]/g,' ').replace(/\s+/g,' ').trim();
}
function normalizeTitle(s: string): string {
  return cleanQuery(s).toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

async function fetchIMDbTitleMetadata(imdbId: string): Promise<Record<string, any>> {
  const result: Record<string, any> = {};
  const pageUrl = 'https://www.imdb.com/title/' + encodeURIComponent(imdbId) + '/';
  const response = await fetchRetry(pageUrl, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' } }, 2);
  if (response?.ok) {
    const html = await response.text();
    const scripts = [...html.matchAll(/<script[^>]+type=[\"']application\/ld\+json[\"'][^>]*>([\s\S]*?)<\/script>/gi)];
    const candidates: any[] = [];
    for (const match of scripts) { try { const parsed = JSON.parse(match[1]); if (Array.isArray(parsed)) candidates.push(...parsed); else if (Array.isArray(parsed?.['@graph'])) candidates.push(...parsed['@graph']); else candidates.push(parsed); } catch { /* ignore malformed JSON-LD */ } }
    const record = candidates.find((item) => { const types = Array.isArray(item?.['@type']) ? item['@type'] : [item?.['@type']]; return types.some((type: string) => /Movie|TVSeries|TVEpisode|TVMiniSeries|CreativeWork/i.test(String(type || ''))) && item?.name; }) || candidates.find((item) => item?.name);
    if (record) {
      const schemaTypes = Array.isArray(record?.['@type']) ? record['@type'] : [record?.['@type']];
      result.imdbContentType = schemaTypes.filter(Boolean).map(String).join(', ');
    }
    const meta = (property: string) => {
      const a = html.match(new RegExp("<meta[^>]+(?:property|name)=[\"']" + property + "[\"'][^>]+content=[\"']([^\"']*)[\"']", 'i'));
      const b = html.match(new RegExp("<meta[^>]+content=[\"']([^\"']*)[\"'][^>]+(?:property|name)=[\"']" + property + "[\"']", 'i'));
      return a?.[1] || b?.[1] || '';
    };
    const title = record?.name || meta('og:title').replace(/\s*-\s*IMDb\s*$/i, '');
    const description = record?.description || meta('og:description');
    if (title) result.title = String(title).replace(/\s*-\s*IMDb\s*$/i, '').trim();
    if (description) result.description = String(description).trim();
    if (Array.isArray(record?.genre)) result.genres = record.genre.join(', '); else if (record?.genre) result.genres = String(record.genre);
    if (result.genres) result.imdbGenres = result.genres;
    const date = record?.datePublished || record?.startDate; if (date) result.year = String(date).slice(0, 4);
    if (record?.duration) result.duration = String(record.duration);
    const people = (value: any) => Array.isArray(value) ? value.map((p) => typeof p === 'string' ? p : p?.name).filter(Boolean).join(', ') : value?.name || '';
    if (record?.actor) result.actors = people(record.actor); if (record?.director) result.director = people(record.director);
    const countries = record?.countryOfOrigin || record?.country; if (countries) result.country = people(countries);
    if (record?.aggregateRating?.ratingValue) result.rating = String(record.aggregateRating.ratingValue);
  }
  // Snapshot only facts read from the title page itself before using any fallback API.
  result.pageEvidenceText = [
    result.title ? 'Title: ' + result.title : '',
    result.description ? 'Description: ' + result.description : '',
    result.genres ? 'Genres: ' + result.genres : '',
    result.year ? 'Year: ' + result.year : '',
    result.duration ? 'Duration: ' + result.duration : '',
    result.country ? 'Country of origin: ' + result.country : '',
    result.director ? 'Director: ' + result.director : '',
    result.actors ? 'Cast: ' + result.actors : '',
  ].filter(Boolean).join('\\n').slice(0, 4500);
  if (!result.title) {
    const suggestion = await fetchRetry('https://v2.sg.media-imdb.com/suggestion/t/' + encodeURIComponent(imdbId) + '.json', { headers: { 'User-Agent': UA, Accept: 'application/json' } }, 2);
    if (suggestion) { try { const data: any = await suggestion.json(); const entry = Array.isArray(data?.d) ? data.d.find((item: any) => item?.id === imdbId) : null; if (entry?.l) { result.title = entry.l; result.suggestionTitle = entry.l; } if (entry?.y) result.year = String(entry.y); } catch { /* optional IMDb fallback */ } }
  }
  result.imdbUrl = pageUrl; return result;
}

async function fetchImdbPoster(imdbId: string): Promise<string | null> {
  // IMDb pages are behind AWS WAF bot protection — datacenter IPs (Workers,
  // Render, CI) receive a 202 challenge instead of HTML, so og:image scraping
  // usually fails. Try IMDb's suggestion API first (the imdb.com search-box
  // backend, NOT WAF-protected) which returns the primary artwork for any
  // title, then fall back to scraping the page meta tags.
  const suggestResponse = await fetchRetry(
    `https://v2.sg.media-imdb.com/suggestion/t/${encodeURIComponent(imdbId)}.json`,
    { headers: { 'User-Agent': UA, Accept: 'application/json' } },
    2,
  );
  if (suggestResponse) {
    try {
      const data: any = await suggestResponse.json();
      const entry = Array.isArray(data?.d) ? data.d.find((item: any) => item?.id === imdbId) : null;
      const imageUrl = typeof entry?.i?.imageUrl === 'string' ? entry.i.imageUrl : '';
      if (imageUrl && /^https:\/\//i.test(imageUrl)) {
        try {
          const image = new URL(imageUrl);
          if (image.protocol === 'https:' && (image.hostname === 'm.media-amazon.com' || image.hostname.endsWith('.media-amazon.com'))) {
            return image.href;
          }
        } catch {
          // Ignore malformed suggestion URLs and try scraping.
        }
      }
    } catch {
      // Malformed suggestion JSON — fall through to scraping.
    }
  }

  // OMDb sometimes returns a valid title record without a poster. Fall back to
  // IMDb's public page metadata so editing can still import the title artwork.
  const pageUrl = `https://www.imdb.com/title/${encodeURIComponent(imdbId)}/`;
  const response = await fetchRetry(pageUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  }, 1);
  if (!response) return null;
  const html = await response.text();
  const candidates = [
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
    /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i,
  ];
  for (const pattern of candidates) {
    const match = html.match(pattern);
    if (!match?.[1]) continue;
    const imageUrl = decodeHtml(match[1].replace(/\\u0026/g, '&'));
    try {
      const image = new URL(imageUrl);
      if (image.protocol === 'https:' && (image.hostname === 'm.media-amazon.com' || image.hostname.endsWith('.media-amazon.com'))) {
        return image.href;
      }
    } catch {
      // Ignore malformed metadata URLs and try the next candidate.
    }
  }
  return null;
}

async function fetchImdbSuggestionPoster(imdbId: string, title: string): Promise<string | null> {
  // IMDb's public title-suggestion endpoint can expose primaryImage even when
  // the HTML page is blocked and OMDb reports Poster=N/A. Match the exact ID;
  // never use a poster belonging to a similarly named programme.
  try {
    if (!/^tt\d+$/i.test(imdbId)) return null;
    const query = cleanQuery(title);
    if (!query) return null;
    const slug = query.replace(/\s+/g, '_');
    const endpoint = 'https://v2.sg.media-imdb.com/suggestion/t/' + encodeURIComponent(slug) + '.json';
    const response = await fetchRetry(endpoint, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json' },
    }, 1);
    if (!response) return null;
    const data = await response.json();
    const match = Array.isArray(data?.d)
      ? data.d.find((item: any) => String(item?.id || '').toLowerCase() === imdbId.toLowerCase())
      : null;
    const candidate = match?.i?.imageUrl || match?.image?.url;
    if (typeof candidate !== 'string') return null;
    const image = new URL(candidate);
    if (image.protocol !== 'https:' || !(image.hostname === 'm.media-amazon.com' || image.hostname.endsWith('.media-amazon.com'))) return null;
    return image.href;
  } catch {
    return null;
  }
}

async function fetchWikidataImageByImdbId(imdbId: string): Promise<string | null> {
  // Prefer a title-specific poster (P3383), then a general image (P18).
  try {
    if (!/^tt\d+$/i.test(imdbId)) return null;
    const query = `SELECT ?image WHERE { ?item wdt:P345 "${imdbId}". { ?item wdt:P3383 ?image. BIND(0 AS ?priority) } UNION { ?item wdt:P18 ?image. BIND(1 AS ?priority) } } ORDER BY ?priority LIMIT 1`;
    const endpoint = 'https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(query);
    const response = await fetchRetry(endpoint, {
      headers: { 'User-Agent': UA, 'Accept': 'application/sparql-results+json' },
    }, 1);
    if (!response) return null;
    const data = await response.json();
    const imageUrl = data?.results?.bindings?.[0]?.image?.value;
    if (typeof imageUrl !== 'string') return null;
    const image = new URL(imageUrl);
    if (image.protocol !== 'https:' || image.hostname !== 'commons.wikimedia.org') return null;
    const marker = '/wiki/Special:FilePath/';
    const markerIndex = image.pathname.indexOf(marker);
    if (markerIndex < 0) return null;
    const fileName = decodeURIComponent(image.pathname.slice(markerIndex + marker.length)).replace(/_/g, ' ');
    return fileName ? fetchCommonsFileImage('File:' + fileName) : null;
  } catch {
    return null;
  }
}

/**
 * Search Wikimedia Commons specifically for programme set/studio/decor photos.
 * A result is accepted only when its filename/description identifies the exact
 * programme title and contains set/studio/stage/decor context.
 */
type DecorImageCandidate = {
  url: string;
  sourceUrl: string;
  description: string;
  licenseStatus: 'reusable' | 'unknown';
  license?: string;
  licenseUrl?: string;
  creator?: string;
  date?: string;
  searchSection?: string;
  candidateType?: 'poster' | 'decor';
};

function isReusableDecorLicense(license: string, licenseUrl: string): boolean {
  const label = license.trim();
  const explicitlyReusable = /^(?:CC0|CC BY(?:-SA)?|Public domain)/i.test(label);
  const restricted = /(?:NC|ND)/i.test(label);
  return explicitlyReusable && !restricted &&
    (licenseUrl.toLowerCase().startsWith('https://') || /^(?:CC0|Public domain)/i.test(label));
}

function buildDecorSearchHints(context: Record<string, any> = {}): string[] {
  const identity = [
    context.format, context.category, context.genres, context.description, context.decorDetails,
    ...(Array.isArray(context.topics) ? context.topics : []),
  ].map((value) => String(value || '').slice(0, 500)).join(' ');
  const hints: string[] = [];
  if (/talk.?show|interview|مصاحبه|گفت.?وگو|تاک.?شو/i.test(identity)) {
    hints.push('talk show interview studio set sofa desk', 'television interview stage set design');
  }
  if (/reality|competition|game.?show|contest|مسابقه|رئالیتی|رقابت/i.test(identity)) {
    hints.push('reality television competition stage set', 'game show studio audience set design');
  }
  if (/news|politic|debate|خبری|سیاسی|مناظره/i.test(identity)) {
    hints.push('newsroom television studio set', 'political debate studio stage design');
  }
  if (/lifestyle|cooking|food|آشپزی|سبک.?زندگی|خانه/i.test(identity)) {
    hints.push('lifestyle television studio kitchen interior set', 'cooking show studio set design');
  }
  if (/morning|breakfast|صبحگاهی|صبح/i.test(identity)) hints.push('morning television show studio interior set');
  if (/podcast|radio|رادیو|پادکست/i.test(identity)) hints.push('podcast radio broadcast studio interior');
  if (/music|musical|performance|concert|موسیقی|هنری/i.test(identity)) {
    hints.push('music television performance stage set design', 'live music show studio stage lighting');
  }
  if (/sports?|football|soccer|basketball|esports|ورزشی|فوتبال|الکترونیک.?اسپورت/i.test(identity)) {
    hints.push('sports broadcast studio analysis desk set', 'esports competition stage studio design');
  }
  if (/documentary|travel|nature|wildlife|مستند|سفر|طبیعت/i.test(identity)) {
    hints.push('travel documentary television set location scenic studio', 'nature programme studio set design');
  }
  if (/business|finance|market|economic|اقتصادی|تجاری|بازار/i.test(identity)) {
    hints.push('business financial news television studio set', 'market analysis broadcast studio design');
  }
  if (/science|education|educational|kids|children|علمی|آموزشی|کودک/i.test(identity)) {
    hints.push('science educational children television studio set', 'kids learning programme stage design');
  }
  if (/award|ceremony|event|live show|جوایز|مراسم|رویداد/i.test(identity)) {
    hints.push('television awards ceremony live event stage design', 'special event broadcast stage set');
  }
  if (/fashion|style|home makeover|مد|خانه/i.test(identity)) {
    hints.push('fashion lifestyle television studio set design', 'home makeover television set interior');
  }
  const topics = (Array.isArray(context.topics) ? context.topics : [])
    .map((value: unknown) => cleanQuery(String(value || '')).slice(0, 70))
    .filter(Boolean).slice(0, 4);
  if (topics.length) hints.push(topics.join(' ') + ' television studio set design');
  const decorDetails = cleanQuery(String(context.decorDetails || '')).slice(0, 160);
  if (decorDetails) hints.push(decorDetails + ' television set decor interior design');
  if (!hints.length) hints.push('television programme studio set design', 'broadcast studio interior production design');
  return [...new Set(hints)].slice(0, 4);
}


function inferDecorImageSection(value: unknown): string {
  const text = String(value || '').normalize('NFKC').toLocaleLowerCase();
  if (/lighting|light design|led wall|نورپردازی|نور صحنه/.test(text)) return 'lighting';
  if (/audience|spectator|تماشاگر|تماشاچی|جایگاه تماشاگر/.test(text)) return 'audience';
  if (/layout|floor plan|seating arrangement|spatial arrangement|چیدمان|پلان|آرایش فضا/.test(text)) return 'layout';
  if (/furniture|sofa|desk|table|chair|counter|مبلمان|میز|صندلی|مبل|پیشخوان/.test(text)) return 'furniture';
  if (/stage|performance|concert|backdrop|platform|صحنه|سکوی اجرا|اجرای زنده/.test(text)) return 'stage';
  return 'overview';
}

function buildDecorSearchContext(info: Record<string, any>, base: Record<string, any>, formTitle = ''): Record<string, any> {
  const facts = info?.research?.facts || {};
  return {
    ...base,
    titleAliases: [formTitle, info.originalTitle, info.title].filter((value) => typeof value === 'string' && value.trim()).slice(0, 3),
    format: info.format || facts.tvmazeType || facts.wikipediaFormat || base.format,
    category: info.category || base.category,
    genres: info.imdbGenres || info.genres || facts.tvmazeGenres || base.genres,
    description: info.description || facts.wikidataDescription || base.description,
    year: info.year || facts.tvmazeYearRange || base.year,
    country: info.country || facts.tvmazeCountry || base.country,
    topics: [...(Array.isArray(base.topics) ? base.topics : []), ...(Array.isArray(facts.tvmazeGenres) ? facts.tvmazeGenres : [])].slice(0, 16),
  };
}



/**
 * Search the specialist portfolio publishers themselves instead of routing
 * every domain-scoped query through Bing. These public pages need no API keys.
 * Each adapter is isolated: one blocked site cannot suppress the others.
 */
async function fetchDirectSpecialistDecorSources(
  titleVariants: string[],
  searchQuery: string,
  matchesProgrammeTitle: (value: string) => boolean,
): Promise<DecorImageCandidate[]> {
  const primary = cleanQuery(titleVariants[0] || '');
  if (!primary) return [];
  const q = encodeURIComponent(searchQuery || (primary + ' television studio set design'));
  const sources: Array<{ name: string; url: string }> = [
    { name: 'NewscastStudio', url: 'https://www.newscaststudio.com/?s=' + q },
    { name: 'Devlin Design Group', url: 'https://ddgtv.com/our-work/' },
    { name: 'TVS WorkHouse', url: 'https://tvs.com.tr/en' },
    { name: 'Seth Easter Design', url: 'https://setheasterdesign.com/work/' },
    { name: 'Michael Gill Designs', url: 'https://www.michaelgilldesigns.com/gallery/' },
    { name: 'Jack Morton', url: 'https://jackmorton.com/work?search=' + q },
    { name: 'Fenhagen Design', url: 'https://www.fenhagendesign.com/' },
    { name: 'Studio Zier', url: 'https://studiozier.com/tv-set-design/' },
    { name: 'Mediastyles', url: 'https://mediastyles.de/en/television/' },
    { name: 'Scott Fleary', url: 'https://www.scottfleary.com/portfolios/' },
    { name: 'Behance', url: 'https://www.behance.net/search/projects?search=' + q },
    { name: 'Pinterest', url: 'https://www.pinterest.com/search/pins/?q=' + q },
  ];
  const output: DecorImageCandidate[] = [];
  const seen = new Set<string>();
  const getAttr = (tag: string, name: string): string => {
    const match = tag.match(new RegExp("(?:^|\\s)" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", 'i'));
    return decodeHtml(match ? (match[1] || match[2] || match[3] || '') : '');
  };
  const cleanText = (value: string) => decodeHtml(value.replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ').trim()).slice(0, 1800);
  const inspectSource = async (source: { name: string; url: string }) => {
    const local: DecorImageCandidate[] = [];
    try {
      const response = await fetchRetry(source.url, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.8' },
        signal: AbortSignal.timeout(4800),
      }, 0);
      if (!response?.ok) return local;
      const html = (await response.text()).slice(0, 1_800_000);
      const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]{0,14000}?)<\/a>/gi)].slice(0, 220);
      for (const match of anchors) {
        const anchorTag = '<a ' + match[1] + '>';
        const block = match[2];
        const imageTags = [...block.matchAll(/<img\b[^>]*>/gi)].slice(0, 4);
        if (!imageTags.length) continue;
        const hrefRaw = getAttr(anchorTag, 'href');
        let sourcePage: URL;
        try {
          sourcePage = new URL(hrefRaw || source.url, source.url);
          if (sourcePage.protocol !== 'https:' || isPrivateOrReservedHost(sourcePage.hostname)) continue;
        } catch { continue; }
        const before = html.slice(Math.max(0, (match.index || 0) - 900), match.index || 0);
        const after = html.slice((match.index || 0) + match[0].length, (match.index || 0) + match[0].length + 700);
        const anchorText = cleanText(getAttr(anchorTag, 'aria-label') + ' ' + getAttr(anchorTag, 'title') + ' ' + block);
        const localEvidence = anchorText + ' ' + cleanText(before) + ' ' + cleanText(after);
        if (!matchesProgrammeTitle(localEvidence)) continue;
        if (!/\b(?:studio|stage|set|decor|interior|broadcast|newsroom|television|production design|filming|audience|lighting|portfolio|project)\b|استودیو|دکور|صحنه|تلویزیون|پخش|طراحی/i.test(localEvidence)) continue;
        for (const imageMatch of imageTags) {
          const imageTag = imageMatch[0];
          const imageAlt = getAttr(imageTag, 'alt');
          const rawImage = getAttr(imageTag, 'data-src') || getAttr(imageTag, 'data-lazy-src') ||
            getAttr(imageTag, 'data-original') || getAttr(imageTag, 'data-image') ||
            getAttr(imageTag, 'src') || getAttr(imageTag, 'srcset').split(',')[0].trim().split(/\s+/)[0];
          if (!rawImage || /^data:/i.test(rawImage)) continue;
          let imageUrl: URL;
          try {
            imageUrl = new URL(rawImage, sourcePage);
            if (imageUrl.protocol !== 'https:' || isPrivateOrReservedHost(imageUrl.hostname)) continue;
          } catch { continue; }
          const imageEvidence = localEvidence + ' ' + imageAlt + ' ' + decodeURIComponent(imageUrl.pathname);
          if (/\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art|thumbnail|avatar)\b|پوستر|لوگو/i.test(imageEvidence)) continue;
          if (!seen.has(imageUrl.href)) {
            seen.add(imageUrl.href);
            local.push({
              url: imageUrl.href,
              sourceUrl: sourcePage.href,
              description: (source.name + ': ' + cleanText(anchorText + ' ' + imageAlt)).slice(0, 1200),
              licenseStatus: 'unknown',
              license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
            });
          }
          if (local.length >= 4) return local;
        }
      }
      // Some portfolio sites expose project titles as links and publish the
      // image only on the detail page. Inspect at most two title-matched pages.
      if (local.length < 2) {
        let inspected = 0;
        for (const match of anchors) {
          if (inspected >= 2 || local.length >= 4) break;
          const anchorTag = '<a ' + match[1] + '>';
          const evidence = cleanText(getAttr(anchorTag, 'aria-label') + ' ' + getAttr(anchorTag, 'title') + ' ' + match[2]);
          if (!matchesProgrammeTitle(evidence) || !/\b(?:studio|stage|set|decor|interior|broadcast|television|production design|project)\b/i.test(evidence)) continue;
          const href = getAttr(anchorTag, 'href');
          if (!href) continue;
          try {
            const detailUrl = new URL(href, source.url);
            if (detailUrl.protocol !== 'https:' || isPrivateOrReservedHost(detailUrl.hostname) || detailUrl.hostname !== new URL(source.url).hostname) continue;
            inspected++;
            const page = await scrapeGenericPage(detailUrl);
            const pageEvidence = [page.title, page.description, page.text].filter(Boolean).join(' ');
            if (page.blocked || !page.image || !matchesProgrammeTitle(evidence + ' ' + pageEvidence) ||
                !/\b(?:studio|stage|set|decor|interior|broadcast|television|production design|filming)\b/i.test(evidence + ' ' + pageEvidence)) continue;
            const imageUrl = new URL(page.image);
            if (imageUrl.protocol !== 'https:' || isPrivateOrReservedHost(imageUrl.hostname) ||
                /\b(?:poster|key[ -]?art|logo|cover[ -]?art)\b/i.test(page.imageAlt || '')) continue;
            if (!seen.has(imageUrl.href)) {
              seen.add(imageUrl.href);
              local.push({
                url: imageUrl.href, sourceUrl: detailUrl.href,
                description: (source.name + ': ' + [page.title, page.description, page.imageAlt].filter(Boolean).join(' — ')).slice(0, 1200),
                licenseStatus: 'unknown', license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
              });
            }
          } catch { /* a single portfolio page must not interrupt other sources */ }
        }
      }
    } catch { /* a single specialist source is optional */ }
    return local;
  };
  // Six concurrent requests per wave keep the Worker fan-out bounded.
  for (let offset = 0; offset < sources.length; offset += 6) {
    const batch = await Promise.all(sources.slice(offset, offset + 6).map(inspectSource));
    for (const results of batch) {
      for (const candidate of results) {
        if (output.length >= 12) break;
        output.push(candidate);
      }
    }
  }
  return output;
}

/** DuckDuckGo HTML is an independent search fallback; Bing is never required. */
async function fetchDuckDuckGoDecorSources(
  titleVariants: string[],
  searchQuery: string,
  matchesProgrammeTitle: (value: string) => boolean,
): Promise<DecorImageCandidate[]> {
  const title = cleanQuery(titleVariants[0] || '');
  if (!title) return [];
  const query = searchQuery || (title + ' television studio set decor');
  const output: DecorImageCandidate[] = [];
  try {
    const endpoint = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
    const response = await fetchRetry(endpoint, {
      headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.8' },
      signal: AbortSignal.timeout(5200),
    }, 0);
    if (!response?.ok) return output;
    const html = (await response.text()).slice(0, 900_000);
    const results = [...html.matchAll(/<a\b([^>]*)class=["'][^"']*\bresult__a\b[^"']*["']([^>]*)>([\s\S]*?)<\/a>/gi)].slice(0, 12);
    const inspected = await Promise.all(results.map(async match => {
      try {
        const tag = '<a ' + match[1] + ' ' + match[2] + '>';
        const href = getDuckDuckGoHref(tag);
        if (!href) return null;
        const pageUrl = new URL(href);
        if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname)) return null;
        const snippet = cleanDuckDuckGoText(match[3]);
        if (!matchesProgrammeTitle(snippet + ' ' + cleanDuckDuckGoText(match[0]))) return null;
        const page = await scrapeGenericPage(pageUrl);
        const evidence = [snippet, page.title, page.description, page.text].filter(Boolean).join(' ');
        if (page.blocked || !page.image || !matchesProgrammeTitle(evidence) ||
            !/\b(?:studio|stage|set|decor|interior|broadcast|television|production design|filming|audience|lighting)\b|استودیو|دکور|صحنه|تلویزیون/i.test(evidence)) return null;
        if (/\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art)\b|پوستر|لوگو/i.test((page.imageAlt || '') + ' ' + page.title + ' ' + page.description)) return null;
        const imageUrl = new URL(page.image);
        if (imageUrl.protocol !== 'https:' || isPrivateOrReservedHost(imageUrl.hostname)) return null;
        return {
          url: imageUrl.href, sourceUrl: pageUrl.href,
          description: [page.title, page.description, snippet].filter(Boolean).join(' — ').slice(0, 1200),
          licenseStatus: 'unknown' as const,
          license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
        };
      } catch { return null; }
    }));
    for (const candidate of inspected) if (candidate) output.push(candidate);
  } catch { /* optional fallback */ }
  return output;
}

function getDuckDuckGoHref(tag: string): string {
  const raw = tag.match(/\bhref=["']([^"']+)["']/i)?.[1] || '';
  if (!raw) return '';
  try {
    const parsed = new URL(decodeHtml(raw), 'https://html.duckduckgo.com');
    const redirect = parsed.searchParams.get('uddg');
    return redirect ? decodeURIComponent(redirect) : parsed.href;
  } catch { return ''; }
}
function cleanDuckDuckGoText(value: string): string {
  return decodeHtml(value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 1200);
}

function isLowTrustDecorSourceHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, '');
  return [
    'pinterest.com', 'instagram.com', 'facebook.com', 'tiktok.com', 'twitter.com', 'x.com',
    'reddit.com', 'tumblr.com', 'imgur.com', 'fandom.com', 'youtube.com',
    'gettyimages.com', 'shutterstock.com', 'alamy.com', 'istockphoto.com', 'adobestock.com',
  ].some(domain => host === domain || host.endsWith('.' + domain));
}

async function fetchDecorImage(title: string, expectedImdbId = '', searchContext: Record<string, any> = {}): Promise<(DecorImageCandidate & { images: DecorImageCandidate[] }) | null> {
  const query = cleanQuery(title);
  const imdbId = /^tt\d+$/i.test(expectedImdbId) ? expectedImdbId.toLowerCase() : '';
  const searchHints = buildDecorSearchHints(searchContext);
  const maxCandidates = Math.min(20, Math.max(1, Number(searchContext.maxCandidates) || 20));
  const fastMode = searchContext.fastMode === true;
  const pageOnly = searchContext.pageOnly === true;
  // IMDb/Wikipedia title is authoritative; the form title is retained as a
  // secondary alias so localized and broadcaster titles can both be found.
  const queryVariants = [...new Set([query, ...(Array.isArray(searchContext.titleAliases) ? searchContext.titleAliases : [])]
    .map((value) => cleanQuery(String(value || ''))).filter((value) => value.length >= 2))].slice(0, 3);
  const titleTokenSets = queryVariants.map((value) => normalizeTitle(value).split(' ').filter(token =>
    token.length > 1 && !['the', 'and', 'for', 'with', 'from', 'show', 'series', 'uk', 'us', 'season', 'special'].includes(token) &&
    !/^\d{4}$/.test(token)));
  const tokens = [...new Set(titleTokenSets.flat())];
  const matchesProgrammeTitle = (text: string) => {
    const evidence = String(text || '');
    if (imdbId && new RegExp('(?:^|[^a-z0-9])' + imdbId + '(?:$|[^a-z0-9])', 'i').test(evidence)) return true;
    const normalized = normalizeTitle(evidence);
    const aliasMatched = titleTokenSets.some((aliasTokens) => {
      if (!aliasTokens.length) return false;
      const matched = aliasTokens.filter(token => normalized.includes(token)).length;
      // Require a meaningful match to the actual programme identity. A single
      // generic word (for example "plan") must not validate unrelated imagery.
      const required = aliasTokens.length <= 3
        ? aliasTokens.length
        : Math.max(2, Math.ceil(aliasTokens.length * 0.6));
      return matched >= required;
    });
    if (aliasMatched) return true;
    const celebrityTraitorsQuery = queryVariants.some(value => /\bcelebrity\b/i.test(value) && /\btraitors?\b/i.test(value));
    const franchiseAndLocation = /\bthe\s+traitors?\b/i.test(normalized) &&
      /\bardross\b|\bcastle\b/i.test(normalized);
    return celebrityTraitorsQuery && franchiseAndLocation;
  };
  if (!queryVariants.length || tokens.length === 0) return null;
  const year = String(searchContext.year || '').match(/\b(?:19|20)\d{2}\b/)?.[0] || '';
  const country = cleanQuery(String(searchContext.country || '')).slice(0, 50);

  // Collect a bounded set of verified web image candidates instead of returning the first hit.
  // Search results are only candidates: programme title and studio/set context
  // must both be present in file metadata or inspected page metadata.
  const candidates: DecorImageCandidate[] = [];
  const posterMode = searchContext.posterMode === true;
  const seen = new Map<string, number>();
  let inspectedImageSourcePages = 0;
  const addCandidate = (candidate: DecorImageCandidate | null) => {
    if (!candidate || (posterMode && candidate.candidateType !== 'poster')) return;
    const existingIndex = seen.get(candidate.url);
    if (existingIndex !== undefined) {
      const existing = candidates[existingIndex];
      if (existing && existing.searchSection === 'overview' && candidate.searchSection && candidate.searchSection !== 'overview') existing.searchSection = candidate.searchSection;
      return;
    }
    if (candidates.length >= maxCandidates) return;
    if (fastMode) {
      const providerImageCandidate = /^(?:google|tavily|serper)-images$/.test(String((candidate as any).provider || ''));
      // Tavily may return an image URL without a publisher-page URL. The
      // preloaded-candidate validator has already checked its own title and
      // decor description; keep it reviewable without scraping the image URL.
      if (!String(candidate.sourceUrl || '').trim() && providerImageCandidate) {
        seen.set(candidate.url, candidates.length);
        candidates.push({ ...candidate, candidateType: candidate.candidateType || 'decor', searchSection: candidate.searchSection || inferDecorImageSection(candidate.description) });
        return;
      }
      try {
        const candidateHost = new URL(candidate.sourceUrl).hostname.toLowerCase();
        const isPublicSocialPage = /(^|\.)instagram\.com$|(^|\.)facebook\.com$/.test(candidateHost);
        const isReferenceImageArchive = /(^|\.)((?:pinterest|behance|gettyimages|shutterstock|alamy|flickr))\.com$/.test(candidateHost);
        // Reference-image archives may supply visual candidates; unknown or restricted licenses never imply republishing permission.
        if (isLowTrustDecorSourceHost(candidateHost) && !(searchContext.allowSocialSources === true && isPublicSocialPage) && !providerImageCandidate && !isReferenceImageArchive) return;
      } catch { return; }
    }
    seen.set(candidate.url, candidates.length);
    candidates.push({ ...candidate, candidateType: candidate.candidateType || 'decor', searchSection: candidate.searchSection || inferDecorImageSection(candidate.description) });
  };

  // Results from the two keyed image routes are still pending candidates, not approved gallery media.
  for (const raw of (Array.isArray(searchContext.preloadedImageCandidates) ? searchContext.preloadedImageCandidates : []).slice(0, 20)) {
    try {
      const imageUrl = new URL(String(raw?.url || ''));
      const rawSourceUrl = String(raw?.sourceUrl || '').trim();
      const sourceUrlCandidate = rawSourceUrl ? new URL(rawSourceUrl) : null;
      const sourceUrl = sourceUrlCandidate && sourceUrlCandidate.href !== imageUrl.href && !/\.(?:jpe?g|png|webp|gif|avif)(?:$|\?)/i.test(sourceUrlCandidate.pathname) ? sourceUrlCandidate : null;
      const description = String(raw?.description || '').slice(0, 1200);
      if (imageUrl.protocol !== 'https:' || isPrivateOrReservedHost(imageUrl.hostname) ||
          (sourceUrl && (sourceUrl.protocol !== 'https:' || isPrivateOrReservedHost(sourceUrl.hostname)))) continue;
      // Do not mistake an image binary URL for its publisher page.
      const evidence = description + (sourceUrl ? ' ' + sourceUrl.hostname + ' ' + sourceUrl.pathname : '');
      const decorContextPattern = /\b(?:studio|stage|set|decor|interior|audience|filming|location|production design(?:er)?|set decoration|set decorator|lighting|furniture|set construction|materials|floor plan|stage layout)\b|استودیو|دکور|صحنه|دکوراسیون|تماشاگر|لوکیشن|نورپردازی|مبلمان|ساخت دکور|متریال|پلان/i;
      let pageEvidence = '';
      // Fetch the publisher page if either identity or decor context is missing
      // from image metadata; do not reject a candidate on sparse metadata alone.
      if (sourceUrl && (!matchesProgrammeTitle(evidence) || !decorContextPattern.test(evidence)) && inspectedImageSourcePages < 12) {
        inspectedImageSourcePages += 1;
        const sourcePage = await scrapeGenericPage(sourceUrl, 6000, 0);
        if (!sourcePage.blocked) pageEvidence = [sourcePage.title, sourcePage.description, sourcePage.text].filter(Boolean).join(' ');
      }
      const verifiedEvidence = evidence + ' ' + pageEvidence;
      const titleMatched = matchesProgrammeTitle(verifiedEvidence);
      const decorContext = decorContextPattern.test(verifiedEvidence);
      if (!titleMatched || !decorContext) continue;
      addCandidate({
        url: imageUrl.href, sourceUrl: sourceUrl?.href || '',
        description: description || 'نامزد تصویر از جست‌وجوی تصویری مستقل',
        licenseStatus: 'unknown',
        license: 'مجوز بازنشر از منبع تصویر تأیید نشده است',
        searchSection: inferDecorImageSection(description),
        provider: String(raw?.provider || 'decor-image-search'),
      } as DecorImageCandidate);
    } catch { /* reject malformed provider image URLs */ }
  }

  // Manual search is authoritative: query Bing Images with the exact text
  // entered by the manager BEFORE broad Commons/title-hint discovery. This
  // prevents generic Commons hits from crowding out the
  // user's exact query. Each result must identify both the programme and decor.
  const manualSearchQuery = cleanQuery(String(searchContext.manualSearchQuery || '')).slice(0, 300);
  const effectiveManualSearchQuery = posterMode
    ? (manualSearchQuery || (queryVariants[0] + ' official programme poster key art cover')).slice(0, 320)
    : (manualSearchQuery || [queryVariants[0], searchContext.format, searchContext.category, searchHints[0], 'television studio set design'].filter(Boolean).join(' ')).slice(0, 320);
  const automaticSearchQuery = effectiveManualSearchQuery || cleanQuery([
    queryVariants[0], searchContext.format, searchContext.category, searchHints[0],
    searchContext.network, searchContext.country, year,
  ].filter(Boolean).join(' ')).slice(0, 320);
  const skipLegacySearch = searchContext.skipLegacySearch === true;
  const directSpecialistPromise = pageOnly || skipLegacySearch ? Promise.resolve([] as DecorImageCandidate[]) : fetchDirectSpecialistDecorSources(queryVariants, automaticSearchQuery, matchesProgrammeTitle);
  const duckDuckGoPromise = pageOnly || skipLegacySearch ? Promise.resolve([] as DecorImageCandidate[]) : fetchDuckDuckGoDecorSources(queryVariants, automaticSearchQuery, matchesProgrammeTitle);
  if (!pageOnly && !skipLegacySearch && effectiveManualSearchQuery) {
    try {
      const endpoint = 'https://www.bing.com/images/search?q=' + encodeURIComponent(effectiveManualSearchQuery) + '&form=HDRSC3&first=1';
      const response = await fetchRetry(endpoint, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml' },
        signal: AbortSignal.timeout(8000),
      }, 0);
      if (response) {
        const html = (await response.text()).slice(0, 2_500_000);
        const cards = [...html.matchAll(/<a\b[^>]*class=["'][^"']*\biusc\b[^"']*["'][^>]*>/gi)].slice(0, 10);
        for (const match of cards) {
          const raw = match[0].match(/\bm=["']([^"']+)["']/i)?.[1];
          if (!raw) continue;
          try {
            const metadata = JSON.parse(decodeHtml(raw));
            const metadataText = String([metadata.t, metadata.desc, metadata.alt].filter(Boolean).join(' '));
            const imageUrl = new URL(String(metadata.murl || ''));
            const sourceUrl = new URL(String(metadata.purl || ''));
            if (imageUrl.protocol !== 'https:' || sourceUrl.protocol !== 'https:' ||
                isPrivateOrReservedHost(imageUrl.hostname) || isPrivateOrReservedHost(sourceUrl.hostname)) continue;
            let page: Awaited<ReturnType<typeof scrapeGenericPage>> = {};
            let combinedEvidence = metadataText;
            let titleMatched = matchesProgrammeTitle(combinedEvidence);
            const posterPattern = /\b(?:poster|key[ -]?art|title[ -]?card|cover[ -]?art|promo(?:tional)?[ -]?image)\b|پوستر/i;
            let decorContext = posterMode
              ? posterPattern.test(combinedEvidence)
              : /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|production design|set construction|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|دکوراسیون|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|تالار/i.test(combinedEvidence);
            if (!titleMatched || !decorContext) {
              if (inspectedImageSourcePages >= 16) continue;
              inspectedImageSourcePages += 1;
              page = await scrapeGenericPage(sourceUrl);
              combinedEvidence += ' ' + [page.title, page.description, page.text].filter(Boolean).join(' ');
              titleMatched = matchesProgrammeTitle(combinedEvidence);
              decorContext = posterMode
                ? posterPattern.test(combinedEvidence)
                : /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|production design|set construction|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|دکوراسیون|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|تالار/i.test(combinedEvidence);
            }
            const imagePath = decodeURIComponent(imageUrl.pathname);
            const posterLike = posterPattern.test(combinedEvidence + ' ' + String(page.imageAlt || '') + ' ' + imagePath);
            const logoLike = /logo|لوگو/i.test([page.title, page.description, page.imageAlt, imagePath].join(' '));
            if (!titleMatched || (posterMode ? !posterLike : (!decorContext && !posterLike)) || logoLike) continue;
            addCandidate({
              url: imageUrl.href,
              candidateType: posterLike ? 'poster' : 'decor',
              sourceUrl: sourceUrl.href,
              description: String([metadataText, page.title, page.description].filter(Boolean).join(' — ')).slice(0, 1200),
              licenseStatus: 'unknown',
              license: 'مجوز بازنشر از منبع تصویر تأیید نشده است',
              searchSection: inferDecorImageSection(effectiveManualSearchQuery),
            });
          } catch { /* malformed manual-search result */ }
          if (candidates.length >= maxCandidates) break;
        }
      }
    } catch { /* continue with the secondary discovery sources */ }
  }



  // Google Images is part of the free-web image route (no API key). Results
  // are suggestions only: the manager reviews them before gallery import.
  if (!pageOnly && !skipLegacySearch && !posterMode && candidates.length < maxCandidates) {
    try {
      const googleImageQuery = cleanQuery([effectiveManualSearchQuery, ...searchHints.slice(0, 3)].filter(Boolean).join(' ')).slice(0, 420);
      const endpoint = 'https://www.google.com/search?tbm=isch&hl=en&safe=off&num=20&q=' + encodeURIComponent(googleImageQuery);
      const response = await fetchRetry(endpoint, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml' },
        signal: AbortSignal.timeout(8500),
      }, 0);
      if (response?.ok) {
        const html = (await response.text()).slice(0, 2_500_000);
        let googleCount = 0;
        for (const match of html.matchAll(/<a\b([^>]*href=["']([^"']+)["'][^>]*)>([\s\S]{0,16000}?)<\/a>/gi)) {
          const block = match[3] || '';
          const imageTag = block.match(/<img\b[^>]*>/i)?.[0] || '';
          if (!imageTag) continue;
          try {
            const anchorUrl = new URL(decodeHtml(match[2] || ''), 'https://www.google.com');
            if (!/(?:^|\/)imgres$/i.test(anchorUrl.pathname)) continue;
            const rawImageUrl = anchorUrl.searchParams.get('imgurl') || '';
            const rawSourceUrl = anchorUrl.searchParams.get('imgrefurl') || '';
            const imageUrl = new URL(rawImageUrl);
            const sourceUrl = rawSourceUrl ? new URL(rawSourceUrl) : null;
            if (imageUrl.protocol !== 'https:' || isPrivateOrReservedHost(imageUrl.hostname) ||
                (sourceUrl && (sourceUrl.protocol !== 'https:' || isPrivateOrReservedHost(sourceUrl.hostname)))) continue;
            const alt = decodeHtml(imageTag.match(/\balt=["']([^"']*)["']/i)?.[1] || '').slice(0, 900);
            const label = decodeHtml(imageTag.match(/\btitle=["']([^"']*)["']/i)?.[1] || '').slice(0, 400);
            addCandidate({
              url: imageUrl.href,
              sourceUrl: sourceUrl?.href || '',
              description: [alt, label, 'Google Images search: ' + googleImageQuery].filter(Boolean).join(' — ').slice(0, 1200),
              licenseStatus: 'unknown',
              license: 'مجوز بازنشر از منبع تصویر تأیید نشده است',
              searchSection: inferDecorImageSection(googleImageQuery),
              provider: 'google-images',
            } as DecorImageCandidate);
            googleCount += 1;
            if (googleCount >= 10 || candidates.length >= maxCandidates) break;
          } catch { /* ignore non-image Google controls and malformed image URLs */ }
        }
        console.info('[fetch-show-info] google_images_candidates', { count: googleCount });
      }
    } catch (error) {
      console.warn('[fetch-show-info] Google Images unavailable', error instanceof Error ? error.name : 'unknown');
    }
  }

  // Independent direct portfolio adapters and DuckDuckGo do not depend on Bing.
  const directSpecialistResults = await directSpecialistPromise;
  for (const candidate of directSpecialistResults) addCandidate(candidate);
  const duckDuckGoResults = await duckDuckGoPromise;
  for (const candidate of duckDuckGoResults) addCandidate(candidate);

  // Reuse title-matched documentary pages as image discovery sources. Many
  // broadcasters publish the studio still as og:image even when image search
  // itself is blocked or rate-limited.
  const researchPageSources = !posterMode && Array.isArray(searchContext.webResearchSources)
    ? searchContext.webResearchSources.filter((source: any) => source && source.sourceType !== 'season-catalogue' && typeof source.url === 'string').slice(0, 5)
    : [];
  let researchPageImageCount = 0;
  const researchPageCandidates = await Promise.all(researchPageSources.map(async (source: any) => {
    try {
      const pageUrl = new URL(source.url);
      const isPublicSocialPage = /(^|\.)instagram\.com$|(^|\.)facebook\.com$/.test(pageUrl.hostname.toLowerCase());
      if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname) ||
          (isLowTrustDecorSourceHost(pageUrl.hostname) && !(searchContext.allowSocialSources === true && isPublicSocialPage))) return null;
      const page = await scrapeGenericPage(pageUrl);
      const evidence = [source.title, source.excerpt, page.title, page.description, page.text].filter(Boolean).join(' ');
      if (page.blocked || !page.image || !matchesProgrammeTitle(evidence) ||
          !/\b(?:studio|stage|set|decor|interior|audience|filming|production design|lighting|location|castle|library|hall)\b|استودیو|دکور|صحنه|تماشاگر|لوکیشن|قلعه|کتابخانه|تالار/i.test(evidence)) return null;
      const imageUrl = new URL(page.image);
      const imageEvidence = [page.imageAlt, page.title, page.description, decodeURIComponent(imageUrl.pathname)].filter(Boolean).join(' ');
      if (imageUrl.protocol !== 'https:' || isPrivateOrReservedHost(imageUrl.hostname) ||
          isLowTrustDecorSourceHost(imageUrl.hostname) ||
          /\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art|thumbnail|avatar)\b|پوستر|لوگو/i.test(imageEvidence)) return null;
      return {
        url: imageUrl.href,
        sourceUrl: pageUrl.href,
        description: [source.title, page.title, page.description, source.excerpt].filter(Boolean).join(' — ').slice(0, 1200),
        licenseStatus: 'unknown' as const,
        license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
      };
    } catch { return null; }
  }));
  for (const candidate of researchPageCandidates) {
    if (candidate) {
      addCandidate(candidate);
      researchPageImageCount += 1;
    }
  }
  console.info('[fetch-show-info] decor_source_results', {
    directSpecialist: directSpecialistResults.length,
    duckDuckGo: duckDuckGoResults.length,
    bingConfiguredAsSupplement: true,
    documentaryPageImages: researchPageImageCount,
  });
  const openverseSearchPromise = pageOnly || skipLegacySearch ? Promise.resolve([] as DecorImageCandidate[]) : (async () => {
    const openverseResults: DecorImageCandidate[] = [];
    // Openverse is a public, supplementary index for openly licensed images.
  // It is optional and isolated: API outages/rate limits never block Commons,
  // Bing, or the programme metadata workflow. Only title + decor evidence pass.
  if (candidates.length < maxCandidates) {
    const openverseQuery = automaticSearchQuery || (queryVariants[0] + ' studio set decor');
    try {
      const params = new URLSearchParams({
        q: openverseQuery.slice(0, 240),
        page_size: '20',
        mature: 'false',
        license: 'by,by-sa,cc0,pdm',
      });
      const endpoint = 'https://api.openverse.org/v1/images/?' + params.toString();
      const response = await fetchRetry(endpoint, {
        headers: { 'User-Agent': UA, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(6000),
      }, 0);
      if (response?.ok) {
        const data = await response.json();
        let inspectedOpenversePages = 0;
        for (const result of (Array.isArray(data?.results) ? data.results : []).slice(0, 20)) {
          try {
            const imageUrl = new URL(String(result?.url || result?.thumbnail || ''));
            const sourceUrl = new URL(String(result?.foreign_landing_url || result?.detail_url || ''));
            if (imageUrl.protocol !== 'https:' || sourceUrl.protocol !== 'https:' ||
                isPrivateOrReservedHost(imageUrl.hostname) || isPrivateOrReservedHost(sourceUrl.hostname)) continue;
            const tags = Array.isArray(result?.tags)
              ? result.tags.map((tag: any) => String(tag?.name || '')).filter(Boolean).join(' ')
              : '';
            const metadataText = [result?.title, tags, result?.source].map(value => String(value || '')).join(' ');
            let evidenceText = metadataText;
            let titleMatched = matchesProgrammeTitle(evidenceText);
            let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|production design|set construction|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|دکوراسیون|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|تالار/i.test(evidenceText);
            let page: Awaited<ReturnType<typeof scrapeGenericPage>> = {};
            if ((!titleMatched || !decorContext) && inspectedOpenversePages < 4) {
              inspectedOpenversePages += 1;
              page = await scrapeGenericPage(sourceUrl);
              evidenceText += ' ' + [page.title, page.description, page.text].filter(Boolean).join(' ');
              titleMatched = matchesProgrammeTitle(evidenceText);
              decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|production design|set construction|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|دکوراسیون|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|تالار/i.test(evidenceText);
            }
            const imagePath = decodeURIComponent(imageUrl.pathname);
            const posterLike = /\b(?:poster|key[ -]?art|title[ -]?card|cover[ -]?art|promo(?:tional)?[ -]?image)\b|پوستر/i.test(
              evidenceText + ' ' + String(page.imageAlt || '') + ' ' + imagePath
            );
            const logoLike = /logo|لوگو/i.test([page.title, page.description, page.imageAlt, imagePath].join(' '));
            if (!titleMatched || (!decorContext && !posterLike) || logoLike) continue;
            const rawLicense = String(result?.license || '').toLowerCase();
            const license = ({ cc0: 'CC0', pdm: 'Public domain', by: 'CC BY', 'by-sa': 'CC BY-SA' } as Record<string, string>)[rawLicense] || rawLicense.toUpperCase();
            const licenseUrl = String(result?.license_url || '');
            openverseResults.push({
              url: imageUrl.href,
              candidateType: posterLike ? 'poster' : 'decor',
              sourceUrl: sourceUrl.href,
              description: String([metadataText, page.title, page.description].filter(Boolean).join(' — ')).slice(0, 1200),
              licenseStatus: isReusableDecorLicense(license, licenseUrl) ? 'reusable' : 'unknown',
              license,
              licenseUrl,
              creator: String(result?.creator || '').slice(0, 400),
            });
            if (openverseResults.length >= 12) break;
          } catch { /* ignore malformed Openverse entries */ }
        }
      }
    } catch { /* Openverse is supplementary; continue with the other providers */ }
  }
    return openverseResults;
  })();
// Episode stills are not automatically accepted as decor, but may be
  // surfaced as clearly-labelled visual candidates when their source page
  // establishes the programme and a visible set/location context. Final
  // gallery insertion still requires visual classification or human approval.

  if (!pageOnly && !skipLegacySearch) {
  const titleVariantsToSearch = fastMode ? queryVariants.slice(0, 1) : queryVariants;
  const suffixesToSearch = fastMode
    ? [...new Set([...searchHints.slice(0, 1), 'television studio set'])].slice(0, 2)
    : [...searchHints.slice(0, 3), 'studio interior'];
  for (const titleVariant of titleVariantsToSearch) {
    for (const suffix of suffixesToSearch) {
    try {
      const endpoint = 'https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=30&gsrsearch=' +
        encodeURIComponent(titleVariant + ' ' + suffix + (year ? ' ' + year : '')) +
        '&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=1200&format=json';
      const response = await fetchRetry(endpoint, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1);
      if (!response) continue;
      const data = await response.json();
      const files = Object.values(data?.query?.pages || {}) as any[];
      for (const file of files) {
        const imageInfo = file?.imageinfo?.[0];
        const titleText = String(file?.title || '').replace(/^File:/i, '').replace(/\.[a-z0-9]+$/i, '');
        const ext = imageInfo?.extmetadata || {};
        const description = decodeHtml(String(ext.ImageDescription?.value || ext.ObjectName?.value || '').replace(/<[^>]*>/g, ' '));
        const license = decodeHtml(String(ext.LicenseShortName?.value || ext.UsageTerms?.value || '').replace(/<[^>]*>/g, ' ')).trim();
        const licenseUrl = decodeHtml(String(ext.LicenseUrl?.value || '').replace(/<[^>]*>/g, ' ')).trim();
        const creator = decodeHtml(String(ext.Artist?.value || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 400);
        const date = decodeHtml(String(ext.DateTimeOriginal?.value || ext.DateTime?.value || '').replace(/<[^>]*>/g, ' ')).trim().slice(0, 120);
        const licenseStatus = isReusableDecorLicense(license, licenseUrl) ? 'reusable' : 'unknown';
        const titleMatched = matchesProgrammeTitle(titleText + ' ' + description);
        const decorContext = /\b(?:studio|stage|set|decor|interior)\b|استودیو|دکور|صحنه|دکوراسیون/i.test(titleText + ' ' + description);
        const candidate = imageInfo?.thumburl || imageInfo?.url;
        if (!titleMatched || !decorContext || typeof candidate !== 'string') continue;
        try {
          const image = new URL(candidate);
          if (image.protocol !== 'https:' || image.hostname !== 'upload.wikimedia.org') continue;
          const sourceUrl = String(imageInfo?.descriptionurl || ('https://commons.wikimedia.org/wiki/' + encodeURIComponent(String(file.title).replace(/ /g, '_'))));
          addCandidate({
            url: image.href, sourceUrl, description: description.slice(0, 1000),
            licenseStatus, license, licenseUrl, creator, date,
          });
        } catch { /* skip malformed candidates */ }
        if (candidates.length >= maxCandidates) break;
      }
    } catch { /* continue with the next Commons query */ }
    if (candidates.length >= maxCandidates) break;
    }
    if (candidates.length >= maxCandidates) break;
  }
  }

  // Search image indexes directly as well as ordinary web pages. Broadcaster
  // articles often expose a poster as og:image; image search provides the
  // actual editorial still and its publisher page separately.
  if (!pageOnly && !skipLegacySearch && candidates.length < maxCandidates) {
    const traitorsQueries = queryVariants.some(value => /\btraitors?\b/i.test(value))
      ? [
          '"The Traitors" Ardross Castle interiors library hall',
          '"The Traitors" Ardross Castle round table room set',
        ]
      : [];
    // Search specialist set-design publishers directly through the image index.
    // These are domain-scoped searches, not brittle HTML scraping of each portfolio.
    const specialistImageQueries = queryVariants.length ? [
      '"' + queryVariants[0] + '" studio set decor (site:newscaststudio.com OR site:ddgtv.com OR site:tvs.com.tr)',
      '"' + queryVariants[0] + '" production design set (site:setheasterdesign.com OR site:michaelgilldesigns.com OR site:jackmorton.com OR site:fenhagendesign.com)',
      '"' + queryVariants[0] + '" television set studio (site:studiozier.com OR site:mediastyles.de OR site:scottfleary.com OR site:behance.net OR site:pinterest.com)',
    ] : [];
    const imageQueries = [
      ...specialistImageQueries,
      ...queryVariants.flatMap((variant) => [
        ...(imdbId ? ['"' + imdbId + '" "' + variant + '" studio set', imdbId + ' "' + variant + '" filming location interior'] : []),
        ...searchHints.slice(0, 3).map((hint) => '"' + variant + '" ' + hint),
        '"' + variant + '" studio set audience',
        '"' + variant + '" television set stage',
        '"' + variant + '" filming location interior architecture',
        '"' + variant + '" villa castle house kitchen ballroom',
        '"' + variant + '" studio construction materials set implementation',
        '"' + variant + '" behind the scenes studio set design construction materials and stage layout',
        '"' + variant + '" round table room set interior',
        '"' + variant + '" library hall interior filming location',
        '"' + variant + '" site:architecturaldigest.com OR site:rts.org.uk studio set design',
        '"' + variant + '" site:aputure.com studio set lighting design case study',
        '"' + variant + '" site:housebeautiful.com OR site:goodhomesmagazine.com OR site:graziadaily.co.uk decor set',
        variant + ' television studio set design wide shot' + (year ? ' ' + year : '') + (country ? ' ' + country : ''),
      ]),
      ...(year ? queryVariants.map((variant) => '"' + variant + '" ' + year + ' television studio interior set') : []),
      ...(country ? queryVariants.map((variant) => '"' + variant + '" ' + country + ' studio location set design') : []),
      ...traitorsQueries,
    ];
    // Six targeted image searches cover the main visual areas without running every source.
    const fastTitle = queryVariants[0] || query;
    const genreAnchor = cleanQuery([
      searchContext.format, searchContext.category, searchContext.genres,
      searchContext.network, searchContext.country, year,
    ].filter(Boolean).join(' ')).slice(0, 140);
    const sectionImageQueries = fastTitle ? [
      '"' + fastTitle + '" ' + genreAnchor + ' television studio set wide shot',
      '"' + fastTitle + '" ' + genreAnchor + ' studio layout host desk guest seating arrangement',
      '"' + fastTitle + '" ' + genreAnchor + ' set furniture sofa desk table chairs',
      '"' + fastTitle + '" ' + genreAnchor + ' studio lighting LED wall backdrop design',
      '"' + fastTitle + '" ' + genreAnchor + ' stage design performance set pieces',
      '"' + fastTitle + '" ' + genreAnchor + ' studio audience seating',
    ] : [];
    const socialImageQueries = searchContext.allowSocialSources === true && !posterMode
      ? [
          'site:instagram.com "' + fastTitle + '" (studio OR set OR stage OR interior OR filming)',
          'site:facebook.com "' + fastTitle + '" (studio OR set OR stage OR interior OR filming)',
        ]
      : [];
    const boundedImageQueries = fastMode
      ? [...new Set([...sectionImageQueries, ...socialImageQueries, ...specialistImageQueries])].slice(0, 9)
      : [...new Set([...imageQueries, ...socialImageQueries])].slice(0, 18);
    for (let batchOffset = 0; batchOffset < boundedImageQueries.length && candidates.length < maxCandidates; batchOffset += 4) {
      const imageQueryBatch = boundedImageQueries.slice(batchOffset, batchOffset + 4);
      await Promise.all(imageQueryBatch.map(async (imageQuery) => {
        if (candidates.length >= maxCandidates) return;
        const searchSection = inferDecorImageSection(imageQuery);
      try {
        const endpoint = 'https://www.bing.com/images/search?q=' + encodeURIComponent(imageQuery) + '&form=HDRSC3';
        const response = await fetchRetry(endpoint, {
          headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml' },
          signal: AbortSignal.timeout(8000),
        }, 0);
        if (!response) return;
        const html = (await response.text()).slice(0, 2_500_000);
        const cards = [...html.matchAll(/<a\b[^>]*class=["'][^"']*\biusc\b[^"']*["'][^>]*>/gi)].slice(0, 10);
        for (const match of cards) {
          const tag = match[0];
          const raw = tag.match(/\bm=["']([^"']+)["']/i)?.[1];
          if (!raw) continue;
          try {
            const metadata = JSON.parse(decodeHtml(raw));
            const metadataText = String([metadata.t, metadata.desc, metadata.alt].filter(Boolean).join(' '));
            const imageUrl = new URL(String(metadata.murl || ''));
            const sourceUrl = new URL(String(metadata.purl || ''));
            if (imageUrl.protocol !== 'https:' || sourceUrl.protocol !== 'https:' ||
                isPrivateOrReservedHost(imageUrl.hostname) || isPrivateOrReservedHost(sourceUrl.hostname)) continue;

            // Image-index metadata is frequently sparse: the programme title
            // may be on the publisher page and the image CDN path may be opaque.
            // Verify the source page before rejecting a candidate for missing
            // title/studio words in the image alt text or filename.
            let page: Awaited<ReturnType<typeof scrapeGenericPage>> = {};
            let titleMatched = matchesProgrammeTitle(metadataText);
            let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|library|hall|round table|production design|set construction|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|کتابخانه|تالار/i.test(metadataText);
            if (!titleMatched || !decorContext) {
              if (inspectedImageSourcePages >= 12) continue;
              inspectedImageSourcePages += 1;
              page = await scrapeGenericPage(sourceUrl);
              const pageEvidence = [page.title, page.description, page.text].filter(Boolean).join(' ');
              const combinedEvidence = metadataText + ' ' + pageEvidence;
              titleMatched = matchesProgrammeTitle(combinedEvidence);
              decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|library|hall|round table|production design|set construction|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|کتابخانه|تالار/i.test(combinedEvidence);
            }
            const imagePath = decodeURIComponent(imageUrl.pathname);
            const posterLike = /\b(?:poster|key[ -]?art|title[ -]?card|cover[ -]?art)\b|پوستر/i.test(
              metadataText + ' ' + String(page.imageAlt || '') + ' ' + String(page.title || '') + ' ' + String(page.description || '') + ' ' + imagePath
            );
            const logoLike = /logo|لوگو/i.test([page.title, page.description, page.imageAlt, imagePath].join(' '));
            if (!titleMatched || (!decorContext && !posterLike) || logoLike) continue;
            addCandidate({
              url: imageUrl.href,
              candidateType: posterLike ? 'poster' : 'decor',
              sourceUrl: sourceUrl.href,
              description: String([metadataText, page.title, page.description].filter(Boolean).join(' — ')).slice(0, 1200),
              licenseStatus: 'unknown',
              license: 'مجوز بازنشر از منبع تصویر تأیید نشده است',
              searchSection,
            });
            if (candidates.length >= maxCandidates) break;
          } catch { /* malformed image metadata is ignored */ }
        }
        } catch { /* image search is optional; retain other discovery sources */ }
      }));
    }
  }

  // Broaden discovery when Commons alone does not provide a full gallery.
  // Each page must independently identify the programme and studio/set context.
  if (!pageOnly && candidates.length < maxCandidates) {
    const specialistWebQueries = queryVariants.length ? [
      '"' + queryVariants[0] + '" studio set decor site:newscaststudio.com OR site:ddgtv.com OR site:tvs.com.tr',
      '"' + queryVariants[0] + '" production design set site:setheasterdesign.com OR site:michaelgilldesigns.com OR site:jackmorton.com OR site:fenhagendesign.com',
      '"' + queryVariants[0] + '" television studio set site:studiozier.com OR site:mediastyles.de OR site:scottfleary.com OR site:behance.net OR site:pinterest.com',
    ] : [];
    const webQueries = fastMode ? specialistWebQueries.slice(0, 2) : [
      ...specialistWebQueries,
      ...queryVariants.flatMap((variant) => [
        ...(imdbId ? ['"' + imdbId + '" "' + variant + '" filming location interior set'] : []),
        '"' + variant + '" television studio set stage decor',
        '"' + variant + '" studio audience set design',
        '"' + variant + '" filming location interior rooms',
        '"' + variant + '" villa castle house kitchen ballroom',
        '"' + variant + '" studio set design construction materials behind the scenes',
        '"' + variant + '" round table room set interior',
        '"' + variant + '" library hall interior filming location',
        ...(year ? ['"' + variant + '" ' + year + ' studio set filming location'] : []),
      ]),
      ...(queryVariants.some(value => /\bcelebrity\b/i.test(value) && /\btraitors?\b/i.test(value))
        ? ['"The Traitors" "Ardross Castle" interior library hall', '"Celebrity Traitors" BBC castle set round table', '"Ardross Castle" Traitors filming location rooms interior']
        : []),
    ];
    for (const searchQuery of webQueries) {
      if (candidates.length >= maxCandidates) break;
      try {
        const endpoint = 'https://www.bing.com/search?format=rss&count=10&q=' + encodeURIComponent(searchQuery);
        const response = await fetchRetry(endpoint, {
          headers: { 'User-Agent': BROWSER_UA, 'Accept': 'application/rss+xml, application/xml, text/xml' },
          signal: AbortSignal.timeout(8000),
        }, 0);
        if (!response) continue;
        const xml = (await response.text()).slice(0, 160000);
        const pageCandidates = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map(match => {
          const field = (name: string) => {
            const value = match[1].match(new RegExp('<' + name + '>([\\s\\S]*?)<\\/' + name + '>', 'i'))?.[1] || '';
            return decodeHtml(value.replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/<[^>]*>/g, ' ').trim());
          };
          return { title: field('title'), url: field('link'), snippet: field('description') };
        }).slice(0, 20);
        const inspected = await Promise.all(pageCandidates.map(async candidate => {
          try {
            const pageUrl = new URL(candidate.url);
            if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname)) return null;
            const page = await scrapeGenericPage(pageUrl);
            if (page.blocked || !page.image) return null;
            const evidenceText = String(page.title || candidate.title || '') + ' ' + String(page.description || '') + ' ' + candidate.snippet;
            const titleMatched = matchesProgrammeTitle(evidenceText);
            const decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|castle|library|hall|round table|production design|lighting)\b|استودیو|دکور|صحنه|دکوراسیون|تماشاگر|قلعه|کتابخانه|تالار/i.test(evidenceText);

            // Many legitimate broadcasters/CDNs use opaque image URLs and
            // omit programme names from filenames/alt text. Requiring the image
            // URL itself to contain "The Last Leg" and "studio" rejected almost
            // every real studio still. Verify the source page identity and its
            // studio/set context instead; reject explicitly poster/logo artwork.
            let imagePath = '';
            try { imagePath = decodeURIComponent(new URL(page.image).pathname); } catch { return null; }
            const imageEvidenceText = String(page.imageAlt || '') + ' ' + String(page.title || '') + ' ' + String(page.description || '') + ' ' + imagePath;
            const imageLooksLikePoster = /\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art)\b|پوستر|لوگو/i.test(imageEvidenceText);
            if (!titleMatched || !decorContext || imageLooksLikePoster) return null;
            const image = new URL(page.image);
            if (image.protocol !== 'https:' || isPrivateOrReservedHost(image.hostname)) return null;
            return {
              url: image.href, sourceUrl: pageUrl.href,
              description: String([page.imageAlt, page.description, candidate.snippet].filter(Boolean).join(' — ')).slice(0, 1200),
              licenseStatus: 'unknown' as const,
              license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
            };
          } catch { return null; }
        }));
        for (const candidate of inspected) addCandidate(candidate);
      } catch { /* Commons candidates remain usable if web search is unavailable */ }
    }
  }

  const openverseResults = await openverseSearchPromise;
  for (const candidate of openverseResults) addCandidate(candidate);

  const sectionOrder = ['overview', 'layout', 'furniture', 'lighting', 'stage', 'audience'];
  const diverseCandidates: DecorImageCandidate[] = [];
  const selectedUrls = new Set<string>();
  for (const section of sectionOrder) {
    const match = candidates.find((item) => item.searchSection === section && !selectedUrls.has(item.url));
    if (match) { diverseCandidates.push(match); selectedUrls.add(match.url); }
  }
  for (const item of candidates) if (!selectedUrls.has(item.url)) { diverseCandidates.push(item); selectedUrls.add(item.url); }
  candidates.splice(0, candidates.length, ...diverseCandidates.slice(0, maxCandidates));
  console.info('[fetch-show-info] decor_image_candidates', { total: candidates.length, maxCandidates, fastMode, sections: [...new Set(candidates.map(item => item.searchSection))] });
  if (!candidates.length) return null;
  return { ...candidates[0], images: candidates };
}

/**
 * Collect independent, title-matched reference evidence for the smart reviewer.
 * Broad/ambiguous search hits are excluded to avoid facts from similarly named shows.
 */
function applyProgramStructure(info: Record<string, any>): void {
  const evidence = info?.research?.facts || {};
  const structure = inferProgramStructure({
    imdbContentType: info.imdbContentType,
    imdbGenres: info.imdbGenres || info.genres,
    imdbDescription: info.description,
    tvmazeType: evidence.tvmazeType,
    tvmazeGenres: evidence.tvmazeGenres,
    wikipediaType: evidence.wikipediaType,
    wikipediaFormat: evidence.wikipediaFormat,
    wikidataDescription: evidence.wikidataDescription,
  });
  // This is the broad programme form, never the archive's user-defined category.
  if (structure) {
    info.format = structure.label;
    info.isFilm = structure.isFilm;
  } else {
    delete info.format;
  }
}

async function fetchProgramResearch(title: string): Promise<{ sources: any[]; facts: Record<string, string> }> {
  const query = cleanQuery(title);
  const sources: any[] = [];
  const facts: Record<string, string> = {};
  if (!query) return { sources, facts };
  const normalizeKey = (value: string) => normalizeTitle(value).replace(/\s+/g, '');
  const queryKey = normalizeKey(query);
  const researchStopWords = new Set(['the', 'and', 'for', 'with', 'from', 'on', 'in', 'of', 'a', 'an', 'to', 'at', 'by', 'show', 'series', 'programme', 'program', 'tv', 'television']);
  const queryTokens = normalizeTitle(query).split(' ').filter(token => token.length > 1 && !researchStopWords.has(token));
  const hasTitleMatch = (text: string) => {
    const normalized = normalizeTitle(text);
    const matched = queryTokens.filter(token => normalized.includes(token)).length;
    const required = Math.max(1, Math.ceil(queryTokens.length * 0.6));
    return queryTokens.length > 0 && matched >= required;
  };
  const excludedDomains = ['irib.ir', 'tv3.ir', 'tv1.ir', 'tv2.ir', 'tv4.ir', 'tv5.ir', 'telewebion.com', 'ifilmtv.ir'];
  const excludedDomainsForResearch = (domain: string) =>
    excludedDomains.some(known => domain === known || domain.endsWith('.' + known));
  const pushSource = (source: any) => {
    if (!source?.url || sources.some(item => item.url === source.url)) return;
    sources.push(source);
  };

  // Public, no-key international TV catalogue. It is a useful structured
  // cross-check, but only exact title matches are accepted as programme facts.
  try {
    const response = await fetchRetry(
      'https://api.tvmaze.com/search/shows?q=' + encodeURIComponent(query),
      { headers: { 'User-Agent': UA, 'Accept': 'application/json' }, signal: AbortSignal.timeout(8000) }, 1,
    );
    if (response) {
      const results = await response.json();
      const exact = (Array.isArray(results) ? results : []).find((entry: any) =>
        normalizeKey(String(entry?.show?.name || '')) === queryKey);
      const show = exact?.show;
      if (show?.url) {
        const summary = String(show.summary || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        const network = show.network?.name || show.webChannel?.name || '';
        const factsList = [
          show.type ? 'Type: ' + show.type : '',
          Array.isArray(show.genres) && show.genres.length ? 'Genres: ' + show.genres.join(', ') : '',
          show.premiered ? 'Premiered: ' + show.premiered : '',
          show.ended ? 'Ended: ' + show.ended : '',
          network ? 'Network/platform: ' + network : '',
          show.officialSite ? 'Official site: ' + show.officialSite : '',
        ].filter(Boolean);
        pushSource({
          type: 'tv_catalogue', language: 'en', title: String(show.name || query),
          url: String(show.url), domain: 'tvmaze.com',
          text: [summary, ...factsList].filter(Boolean).join('\n').slice(0, 3500),
          evidenceNote: 'Structured entry from the public TVmaze catalogue; verify regional titles and dates against another source.',
        });
        facts.tvmazeUrl = String(show.url);
        if (show.type) facts.tvmazeType = String(show.type);
        if (Array.isArray(show.genres) && show.genres.length) facts.tvmazeGenres = show.genres.join(', ');
      }
    }
  } catch { /* continue with independent sources */ }

  // Exact-title encyclopedia records in Persian or English.
  for (const lang of ['fa', 'en']) {
    try {
      const search = await fetchRetry(
        `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srnamespace=0&srlimit=5&format=json&srsearch=${encodeURIComponent(query)}`,
        { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1,
      );
      if (!search) continue;
      const data = await search.json();
      const candidates = Array.isArray(data?.query?.search) ? data.query.search : [];
      const page = candidates.find((item: any) => normalizeKey(String(item?.title || '')) === queryKey);
      if (!page?.title) continue;
      const summaryResponse = await fetchRetry(
        `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(page.title)}`,
        { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1,
      );
      if (!summaryResponse) continue;
      const summary = await summaryResponse.json();
      const extract = String(summary?.extract || '').trim();
      const url = String(summary?.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(page.title).replace(/ /g, '_'))}`);
      const programmeFormat = await fetchWikipediaFormat(lang, String(page.title));
      const programmeType = await fetchWikipediaInfoboxProgramType(lang, String(page.title));
      if (programmeType) facts.wikipediaType = programmeType;
      if (programmeFormat) facts.wikipediaFormat = programmeFormat;
      if (extract) {
        pushSource({ type: 'wikipedia', language: lang, title: String(summary?.title || page.title), url, domain: lang + '.wikipedia.org', text: extract.slice(0, 2200) });
        facts.wikipediaTitle = String(summary?.title || page.title);
        facts.wikipediaUrl = url;
        facts.wikipediaExtract = extract.slice(0, 2200);
      }
      break;
    } catch { /* encyclopedia unavailable: continue with other sources */ }
  }

  for (const language of ['en', 'fa']) {
    try {
      const endpoint = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(query)}&language=${language}&uselang=${language}&type=item&limit=5&format=json`;
      const response = await fetchRetry(endpoint, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1);
      if (!response) continue;
      const data = await response.json();
      const entity = (Array.isArray(data?.search) ? data.search : []).find((item: any) => normalizeKey(String(item?.label || '')) === queryKey);
      if (!entity?.id) continue;
      const entityUrl = String(entity.concepturi || `https://www.wikidata.org/wiki/${entity.id}`);
      const description = String(entity.description || '').trim();
      pushSource({ type: 'wikidata', language, title: String(entity.label || query), url: entityUrl, domain: 'wikidata.org', text: description, entityId: entity.id });
      if (description) facts.wikidataDescription = description;
      facts.wikidataUrl = entityUrl;
      break;
    } catch { /* try the next Wikidata language */ }
  }

  // Discover international reference pages only. Broadcaster/streaming sites
  // are intentionally excluded: the archive owner asked for independent
  // foreign references rather than domestic broadcaster sources.
  const webQueries = [
    `"${query}" television programme TV show series`,
    `"${query}" site:imdb.com/title OR site:thetvdb.com OR site:tvmaze.com OR site:themoviedb.org`,
    `"${query}" television cast episodes release date review`,
    `"${query}" official broadcaster channel network country of origin`,
    `"${query}" synopsis themes genre subject matter`,
    `"${query}" episode format recurring segments programme structure`,
    `"${query}" television studio set design stage decor audience`,
    `"${query}" studio interior set materials colors audience seating capacity`,
    `"${query}" filming locations office workplace homes houses properties interiors`,
    `"${query}" production design interior architecture office real estate filming locations`,
    `"${query}" behind the scenes production design set designer studio interior`,
    `"${query}" site:rts.org.uk OR site:architecturaldigest.com production design set design`,
    `"${query}" site:aputure.com lighting designer studio set`,
    `"${query}" site:bbc.co.uk OR site:bbc.com filming location castle interior set design`,
    `"${query}" site:housebeautiful.com decor set interior filming location`,
    `"${query}" site:goodhomesmagazine.com decor set interior`,
    `"${query}" site:graziadaily.co.uk set decor interior design`,
    ...(/\\btraitors?\\b/i.test(query) ? [
      '"The Traitors" Ardross Castle interiors set design',
      '"The Traitors" round table room library hall set',
    ] : []),
  ];
  const webResults = await Promise.all(webQueries.map(async searchQuery => {
    try {
      const endpoint = 'https://www.bing.com/search?format=rss&count=8&q=' + encodeURIComponent(searchQuery);
      const response = await fetchRetry(endpoint, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept': 'application/rss+xml, application/xml, text/xml' },
        signal: AbortSignal.timeout(8000),
      }, 0);
      if (!response) return [];
      const xml = (await response.text()).slice(0, 180000);
      return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map(match => {
        const field = (name: string) => {
          const tagStart = '<' + name + '>';
          const tagEnd = '</' + name + '>';
          const tagIndex = match[1].indexOf(tagStart);
          const tagEndIndex = tagIndex >= 0 ? match[1].indexOf(tagEnd, tagIndex + tagStart.length) : -1;
          const value = tagEndIndex > tagIndex ? match[1].slice(tagIndex + tagStart.length, tagEndIndex) : '';
          return decodeHtml(value.replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/<[^>]*>/g, ' ').trim());
        };
        const resultTitle = field('title');
        const resultUrl = field('link');
        const snippet = field('description').slice(0, 900);
        try {
          const parsed = new URL(resultUrl);
          if (parsed.protocol !== 'https:' || isPrivateOrReservedHost(parsed.hostname)) return null;
          const domain = parsed.hostname.replace(/^www\./i, '').toLowerCase();
          if (domain === 'ir' || domain.endsWith('.ir') || excludedDomainsForResearch(domain)) return null;
          const normalizedEvidence = normalizeTitle(resultTitle + ' ' + snippet);
          if (!hasTitleMatch(normalizedEvidence)) return null;
          return {
            type: 'international_web_search',
            language: /[\u0600-\u06FF]/.test(resultTitle + ' ' + snippet) ? 'fa' : 'en',
            title: resultTitle.slice(0, 300), url: parsed.href, domain,
            sourceClass: 'international_reference',
            text: snippet,
            evidenceNote: 'Search-result excerpt only; not the full page. Treat as a lead until the linked page is checked.',
          };
        } catch { return null; }
      }).filter(Boolean);
    } catch { return []; }
  }));
  const searchLeads = webResults.flat().filter(Boolean);
  for (const result of searchLeads) {
    pushSource(result);
    if (sources.filter(source => source.type === 'international_web_search').length >= 6) break;
  }

  // Inspect a small number of matching public pages, rather than treating a
  // search snippet as verified evidence. Only page metadata that independently
  // repeats the programme title and contains relevant programme context is kept.
  const pageCandidates = searchLeads.slice(0, 4);
  const inspectedPages = await Promise.all(pageCandidates.map(async (candidate: any) => {
    try {
      const pageUrl = new URL(String(candidate.url || ''));
      if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname)) return null;
      const page = await scrapeGenericPage(pageUrl);
      const pageTitle = String(page.title || candidate.title || '').trim();
      const pageDescription = String(page.description || '').trim();
      const pageText = pageTitle + ' ' + pageDescription;
      if (page.blocked || pageDescription.length < 100 || !hasTitleMatch(pageText)) return null;
      return {
        type: 'international_page_metadata',
        topic: candidate.topic || 'general',
        language: /[\u0600-\u06FF]/.test(pageText) ? 'fa' : 'en',
        title: pageTitle.slice(0, 300),
        url: pageUrl.href,
        domain: pageUrl.hostname.replace(/^www\./i, '').toLowerCase(),
        sourceClass: 'international_reference',
        text: pageDescription.slice(0, 2600),
        evidenceNote: 'Title and description were read from the linked public page; this is stronger than a search-result excerpt but still requires field-specific interpretation.',
      };
    } catch { return null; }
  }));
  for (const page of inspectedPages) if (page) pushSource(page);

  facts.webSearchCount = String(sources.filter(source => source.type === 'international_web_search').length);
  facts.webSearchProvider = 'Bing RSS + TVmaze + Wikipedia + Wikidata';
  facts.researchScope = 'international_external_sources_only';
  return { sources: sources.slice(0, 10), facts };
}

async function fetchCommonsFileDetails(fileTitle: string): Promise<{ image: string; sourceUrl: string; description: string; artist: string; date: string; license: string } | null> {
  const title = String(fileTitle || '').trim();
  if (!/^File:/i.test(title)) return null;
  try {
    const endpoint = 'https://commons.wikimedia.org/w/api.php?action=query&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=1600&format=json&titles=' + encodeURIComponent(title);
    const response = await fetchRetry(endpoint, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1);
    if (!response) return null;
    const data = await response.json();
    const page = Object.values(data?.query?.pages || {})[0] as any;
    const imageInfo = page?.imageinfo?.[0];
    const candidate = imageInfo?.thumburl || imageInfo?.url;
    if (typeof candidate !== 'string') return null;
    const image = new URL(candidate);
    if (image.protocol !== 'https:' || image.hostname !== 'upload.wikimedia.org') return null;
    const ext = imageInfo?.extmetadata || {};
    const plain = (value: unknown) => decodeHtml(String(value || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
    const description = plain(ext.ImageDescription?.value || ext.ObjectName?.value).slice(0, 4000);
    return {
      image: image.href,
      sourceUrl: String(imageInfo?.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`),
      description,
      artist: plain(ext.Artist?.value).slice(0, 500),
      date: plain(ext.DateTimeOriginal?.value || ext.DateTime?.value).slice(0, 120),
      license: plain(ext.LicenseShortName?.value).slice(0, 120),
    };
  } catch {
    return null;
  }
}

async function fetchCommonsFileImage(fileTitle: string): Promise<string | null> {
  const title = String(fileTitle || '').trim();
  if (!/^File:/i.test(title)) return null;
  const response = await fetchRetry(
    'https://commons.wikimedia.org/w/api.php?action=query&prop=imageinfo&iiprop=url&iiurlwidth=1200&format=json&titles=' + encodeURIComponent(title),
    { headers: { 'User-Agent': UA, 'Accept': 'application/json' } },
    1,
  );
  if (!response) return null;
  const data = await response.json();
  const page = Object.values(data?.query?.pages || {})[0] as any;
  const candidate = page?.imageinfo?.[0]?.thumburl || page?.imageinfo?.[0]?.url;
  if (typeof candidate !== 'string') return null;
  try {
    const image = new URL(candidate);
    if (image.protocol === 'https:' && (image.hostname === 'upload.wikimedia.org' || image.hostname === 'thumb.wikimedia.org')) return image.href;
  } catch {
    // Ignore malformed Commons image URLs.
  }
  return null;
}

async function fetchWikipediaShowImage(title: string): Promise<string | null> {
  const query = cleanQuery(title);
  if (!query) return null;

  // Search the English and Persian encyclopedias before falling back to
  // Wikimedia Commons. This matters for Iranian programmes whose articles
  // or studio images are indexed only in Persian.
  for (const lang of ['en', 'fa', 'ja']) {
    const search = await fetchRetry(
      `https://${lang}.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrnamespace=0&gsrlimit=6&prop=pageimages&piprop=original|thumbnail&pithumbsize=1200&format=json`,
      { headers: { 'User-Agent': UA, 'Accept': 'application/json' } },
      1,
    );
    if (!search) continue;
    const data = await search.json();
    const pages = Object.values(data?.query?.pages || {}) as any[];
    const normalizedQuery = normalizeTitle(query);
    for (const page of pages) {
      // Require a close title match; never attach the first vaguely related
      // Wikipedia image to an unrelated programme with an ambiguous name.
      const pageTitle = normalizeTitle(String(page?.title || ''));
      if (pageTitle !== normalizedQuery && pageTitle.replace(/\s+/g, '') !== normalizedQuery.replace(/\s+/g, '')) continue;
      const candidate = page?.original?.source || page?.thumbnail?.source;
      if (typeof candidate !== 'string') continue;
      try {
        const image = new URL(candidate);
        if (image.protocol === 'https:' && image.hostname === 'upload.wikimedia.org') return image.href;
      } catch {
        // Ignore malformed image URLs and continue to the next result.
      }
    }
  }

  const commons = await fetchRetry(
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrnamespace=6&gsrlimit=8&prop=imageinfo&iiprop=url&iiurlwidth=1200&format=json`,
    { headers: { 'User-Agent': UA, 'Accept': 'application/json' } },
    1,
  );
  if (!commons) return null;
  const commonsData = await commons.json();
  const files = Object.values(commonsData?.query?.pages || {}) as any[];
  for (const file of files) {
    const fileTitle = normalizeTitle(String(file?.title || '').replace(/^File:/i, '').replace(/\.[a-z0-9]+$/i, ''));
    if (!fileTitle.includes(normalizeTitle(query))) continue;
    const candidate = file?.imageinfo?.[0]?.thumburl || file?.imageinfo?.[0]?.url;
    if (typeof candidate !== 'string') continue;
    try {
      const image = new URL(candidate);
      if (image.protocol === 'https:' && image.hostname === 'upload.wikimedia.org') return image.href;
    } catch {
      // Ignore malformed Commons results.
    }
  }
  return null;
}

/**
 * Generic public-page scraper: read og:title / og:description / og:image (with
 * twitter:* and <title> fallbacks) from ANY public HTTPS page so every
 * program link works in the add/edit flow — network sites, news pages, show
 * pages, streaming portals — not just IMDb/Wikipedia.
 */
async function scrapeGenericPage(pageUrl: URL, timeoutMs = 12000, retries = 1): Promise<{ title?: string; description?: string; image?: string; imageAlt?: string; text?: string; blocked?: boolean }> {
  const out: { title?: string; description?: string; image?: string; imageAlt?: string; text?: string; blocked?: boolean } = {};
  if (isPrivateOrReservedHost(pageUrl.hostname)) return { blocked: true };
  const response = await fetchRetry(pageUrl.href, {
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'fa,en;q=0.8',
    },
    signal: AbortSignal.timeout(timeoutMs),
  }, retries);
  // Non-OK / unreachable / bot-challenge: the source refused server-side access.
  if (!response) return { blocked: true };
  let html = '';
  try { html = await response.text(); } catch { return out; }
  if (html.length > 3_000_000) html = html.slice(0, 3_000_000);
  const meta = (prop: string): string | null => {
    const patterns = [
      new RegExp(`<meta[^>]+(?:property|name)=['"]${prop}['"][^>]*content=['"]([^'"]+)['"]`, 'i'),
      new RegExp(`<meta[^>]+content=['"]([^'"]+)['"][^>]*(?:property|name)=['"]${prop}['"]`, 'i'),
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match?.[1]) return match[1];
    }
    return null;
  };
  const decode = (value: unknown): string => decodeHtml(String(value ?? '').trim());
  const rawTitle = meta('og:title') || meta('twitter:title');
  const rawDescription = meta('og:description') || meta('twitter:description') || meta('description');
  const rawImage = meta('og:image:secure_url') || meta('og:image') || meta('twitter:image');
  const rawImageAlt = meta('og:image:alt') || meta('twitter:image:alt');
  if (rawImageAlt) out.imageAlt = decode(rawImageAlt).slice(0, 500);
  // Read visible page copy as well as Open Graph metadata. Broadcaster pages
  // often describe the programme/studio in their body while share tags contain
  // only a generic title and image URL.
  const visibleText = decode(html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[\t\r\n]+/g, ' ')
  ).replace(/\s+/g, ' ').trim();
  if (visibleText) out.text = visibleText.slice(0, 7000);
  if (rawTitle) {
    const title = decode(rawTitle);
    if (title) out.title = title.slice(0, 300);
  }
  if (rawDescription) {
    const description = decode(rawDescription);
    if (description) out.description = description.slice(0, 2000);
  }
  if (rawImage) {
    const raw = decode(rawImage).replace(/\u0026/g, '&');
    try {
      const resolved = new URL(raw, pageUrl);
      if (resolved.protocol === 'https:' && !isPrivateOrReservedHost(resolved.hostname)) {
        out.image = resolved.href;
      }
    } catch { /* ignore malformed share images */ }
  }
  if (!out.title) {
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (titleMatch?.[1]) {
      const title = decodeHtml(titleMatch[1]).replace(/\s+/g, ' ').trim();
      if (title) out.title = title.slice(0, 300);
    }
  }
  // Neither share metadata nor a real <title>: this is a bot-challenge or
  // interstitial page, i.e. the source blocked server-side access.
  if (!out.title && !out.description && !out.image) return { blocked: true };
  return out;
}

async function fetchRetry(url: string, opts: any = {}, retries = 2) {
  for (let i=0; i<=retries; i++) {
    try { const r = await fetch(url, { ...opts, signal: opts.signal || AbortSignal.timeout(12000) }); if (r.ok) return r; if (r.status===429) { await new Promise(x=>setTimeout(x,3000*(i+1))); continue; } }
    catch(e) { if (i===retries) throw e; await new Promise(x=>setTimeout(x,1500)); }
  }
  return null;
}

export async function POST(request: NextRequest) {
  // --- Auth: requires add_shows or edit_shows permission (admin/editor by default).
  // Previously this endpoint was unauthenticated and used the project's shared
  // public OMDB API key — anyone could call it and exhaust the daily quota. ---
  const gate = await gatePermissionAny(request, 'add_shows', 'edit_shows');
  if (!gate.ok) {
    const error = gate.reason === 'unauthenticated'
      ? 'احراز هویت لازم است'
      : gate.reason === 'auth-service-unavailable'
        ? 'سرویس احراز هویت موقتاً در دسترس نیست؛ چند لحظه بعد دوباره تلاش کنید'
        : 'دسترسی غیرمجاز — حساب شما مجوز افزودن یا ویرایش برنامه را ندارد';
    return NextResponse.json({ error }, { status: gate.status });
  }
  try {
    const requestBody = await request.json();
    const { url, category = '', showName = '', isDecor: explicitIsDecor, mode, skipDecorSearch = false } = requestBody || {};
    const rawDecorSearchContext = requestBody?.decorSearchContext && typeof requestBody.decorSearchContext === 'object'
      ? requestBody.decorSearchContext : {};
    const decorSearchContext = {
      format: String(rawDecorSearchContext.format || '').slice(0, 120),
      category: String(rawDecorSearchContext.category || category || '').slice(0, 160),
      genres: String(rawDecorSearchContext.genres || '').slice(0, 240),
      description: String(rawDecorSearchContext.description || '').slice(0, 700),
      network: String(rawDecorSearchContext.network || '').slice(0, 160),
      country: String(rawDecorSearchContext.country || '').slice(0, 100),
      year: String(rawDecorSearchContext.year || '').slice(0, 40),
      topics: Array.isArray(rawDecorSearchContext.topics)
        ? rawDecorSearchContext.topics.slice(0, 16).map((value: unknown) => String(value || '').slice(0, 80)).filter(Boolean)
        : [],
      titleAliases: Array.isArray(rawDecorSearchContext.titleAliases)
        ? [...new Set(rawDecorSearchContext.titleAliases.map((value: unknown) => cleanQuery(String(value || '')).slice(0, 180)).filter((value: string) => value.length >= 2))].slice(0, 5)
        : [],
      decorDetails: String(rawDecorSearchContext.decorDetails || '').slice(0, 400),
      manualSearchQuery: cleanQuery(String(rawDecorSearchContext.manualSearchQuery || '')).slice(0, 420),
    };
    const isDecor = typeof explicitIsDecor === 'boolean'
      ? explicitIsDecor
      : /(?:^|[,،\s])(?:دکور|decor)(?:$|[,،\s])/i.test(String(category || ''));
    const info: Record<string, any> = {};
    if (mode === 'posterResearch') {
      const posterTitle = cleanQuery(String(showName || ''));
      if (!posterTitle) return NextResponse.json({ error: 'عنوان برنامه برای جست‌وجوی کاور لازم است' }, { status: 400 });
      const imdbId = String(requestBody?.imdbId || requestBody?.imdbUrl || '').match(/\btt\d+\b/i)?.[0] || '';
      const posterResult = await fetchDecorImage(posterTitle, imdbId, {
        posterMode: true,
        fastMode: true,
        maxCandidates: 20,
        manualSearchQuery: posterTitle + ' official programme poster key art cover',
        titleAliases: [posterTitle],
      });
      const posterCandidates = (posterResult?.images || [])
        .filter((item) => item.candidateType === 'poster' && /^https:\/\//i.test(item.url))
        .slice(0, 20);
      return NextResponse.json({
        info: {
          title: posterTitle,
          posterCandidates,
          posterCandidateLimit: 20,
          posterSelectionLimit: 8,
          posterResearchProvider: 'bing-images',
        },
      }, { headers: { 'Cache-Control': 'no-store, private' } });
    }

    if (mode === 'decorOnly') {
      const decorTitle = cleanQuery(String(showName || ''));
      if (!decorTitle) return NextResponse.json({ error: 'عنوان برنامه برای جست‌وجوی دکور لازم است' }, { status: 400 });
      const imdbId = String(requestBody?.imdbId || requestBody?.imdbUrl || '').match(/\btt\d+\b/i)?.[0] || '';
      const manualQuery = cleanQuery(String(decorSearchContext.manualSearchQuery || '')) ||
        [decorTitle, decorSearchContext.format, decorSearchContext.category, 'television studio set design stage interior'].filter(Boolean).join(' ');
      const imageProvider = requestBody?.decorImageProvider === 'serper' || requestBody?.decorImageProvider === 'tavily'
        ? requestBody.decorImageProvider : 'web';
      const titleAliases = [...new Set([decorTitle, ...(Array.isArray(decorSearchContext.titleAliases) ? decorSearchContext.titleAliases : [])])].slice(0, 5);
      let decor: any = null;
      if (imageProvider === 'web') {
        const webDecor = await fetchDecorImage(decorTitle, imdbId, {
          ...decorSearchContext, fastMode: true, maxCandidates: 20, manualSearchQuery: manualQuery,
          titleAliases, allowSocialSources: true,
        }).catch(() => null);
        decor = webDecor?.images?.length ? { ...webDecor.images[0], images: webDecor.images } : null;
        info.decorSearchDiagnostics = { provider: 'web', configured: true, cached: false, error: null, candidates: webDecor?.images?.length || 0, fallbackUsed: false };
      } else {
        const selectedSearch = await searchDecorImagesWithTavily(undefined, manualQuery, imageProvider).catch(error => ({
          items: [], configured: false, cached: false, error: String(error).slice(0, 120),
        }));
        const preloaded = (selectedSearch.items || []).map((item: any) => ({
          url: item.url, sourceUrl: item.sourceUrl || '', description: item.description || '',
          provider: item.provider || (imageProvider === 'serper' ? 'serper-images' : 'tavily-images'),
        }));
        const validated = preloaded.length ? await fetchDecorImage(decorTitle, imdbId, {
          ...decorSearchContext, fastMode: true, maxCandidates: 20, titleAliases,
          allowSocialSources: true, skipLegacySearch: true, preloadedImageCandidates: preloaded,
        }).catch(() => null) : null;
        decor = validated?.images?.length ? { ...validated.images[0], images: validated.images } : null;
        info.decorSearchDiagnostics = {
          provider: imageProvider, configured: selectedSearch.configured, cached: selectedSearch.cached,
          error: selectedSearch.error || null, candidates: selectedSearch.items?.length || 0,
          validatedCandidates: validated?.images?.length || 0, fallbackUsed: false,
        };
      }
      if (decor) {
        info.decorImage = decor.url;
        info.decorImageSource = decor.sourceUrl;
        info.decorImageDescription = decor.description;
        info.decorImages = decor.images;
      } else info.decorImages = [];
      return NextResponse.json({ info });
    }
    let imdbEvidenceText = '';
    let imdbSuggestionTitle = '';

    // ── Name-only search mode ──────────────────────────────────────────
    // When the user provides just a program name (no URL), automatically
    // search OMDb first, then Wikipedia (English + Persian), and return the
    // best match with title + description + image + links. This lets admins
    // add a program by typing its name instead of hunting for a URL.
    if (typeof url !== 'string' || !url.trim()) {
      const nameQuery = cleanQuery(String(showName || ''));
      if (!nameQuery) return NextResponse.json({ error: 'نام برنامه یا لینک IMDb/ویکی‌پدیا لازم است' }, { status: 400 });

      // 1) OMDb by-title search
      try {
        const r = await fetchRetry(`https://www.omdbapi.com/?s=${encodeURIComponent(nameQuery)}&apikey=${encodeURIComponent(OMDB_API_KEY)}`, {}, 1);
        if (r) {
          const d = await r.json();
          const normalizedQuery = normalizeTitle(nameQuery);
          const first = Array.isArray(d.Search)
            ? d.Search.find((candidate: any) => normalizeTitle(String(candidate?.Title || '')) === normalizedQuery)
            : null;
          if (first?.imdbID) {
            const dr = await fetchRetry(`https://www.omdbapi.com/?i=${encodeURIComponent(first.imdbID)}&apikey=${encodeURIComponent(OMDB_API_KEY)}&plot=full`, {}, 1);
            if (dr) {
              const record = await dr.json();
              if (record?.Response === 'True') {
                if (record.Title) info.title = record.Title;
                if (record.Type && record.Type !== 'N/A') info.imdbContentType = String(record.Type);
                if (record.Genre && record.Genre !== 'N/A') info.genres = String(record.Genre);
                if (record.Plot && record.Plot !== 'N/A') info.description = record.Plot;
                if (record.Poster && record.Poster !== 'N/A' && /^https:\/\//i.test(record.Poster)) {
                  info.programImage = record.Poster;
                  if (!isDecor) info.image = record.Poster;
                }
                if (record.Country && record.Country !== 'N/A') info.country = record.Country;
                if (record.Year && record.Year !== 'N/A') info.year = record.Year;
                info.imdbUrl = `https://www.imdb.com/title/${first.imdbID}/`;
              }
            }
          }
        }
      } catch { /* OMDb unreachable — fall through to Wikipedia */ }

      // 2) Wikipedia search (English + Persian) — fill title/description/image if OMDb missed
      if (!info.title || !info.image) {
        for (const lang of ['en', 'fa']) {
          if (info.title && info.image) break;
          try {
            const sr = await fetchRetry(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srnamespace=0&srlimit=3&format=json&srsearch=${encodeURIComponent(nameQuery)}`, { headers: { 'User-Agent': UA } }, 1);
            if (!sr) continue;
            const sd = await sr.json();
            const exactPage = (sd?.query?.search || []).find((candidate: any) => normalizeTitle(String(candidate?.title || '')) === normalizeTitle(nameQuery));
            const pageTitle = exactPage?.title;
            if (!pageTitle) continue;
            const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
            if (!r) continue;
            const d = await r.json();
            if (!info.title && d.title) info.title = d.title;
            const intro = await fetchWikipediaIntro(lang, pageTitle);
            if (!info.description && intro) info.description = intro;
            else if (!info.description && d.extract) info.description = d.extract;

            if (!info.programImage) {
              const programmeImage = d.originalimage?.source || d.thumbnail?.source;
              if (programmeImage) {
                info.programImage = programmeImage;
                if (!isDecor) info.image = programmeImage;
              }
            }
            if (!info.wikiUrl) info.wikiUrl = `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(pageTitle.replace(/ /g, '_'))}`;
          } catch { /* ignore — try next lang */ }
        }
      }

      // 3) Decor artwork is resolved independently from programme artwork.
      if (isDecor) {
        const decor = await fetchDecorImage(info.title || nameQuery, String(info.imdbUrl || '').match(/\btt\d+\b/i)?.[0] || '', buildDecorSearchContext(info, decorSearchContext, nameQuery));
        if (decor) {
          info.decorImage = decor.url;
          info.decorImageSource = decor.sourceUrl;
          info.decorImageDescription = decor.description;
          info.decorImages = decor.images;
        }
      }

      if (!info.title && !info.description && !info.image) {
        return NextResponse.json({ error: 'برنامه‌ای با این نام پیدا نشد. نام را دقیق‌تر وارد کنید یا لینک IMDb/ویکی‌پدیا را مستقیم بدهید.' }, { status: 404 });
      }
      // Persian-only policy: translate an English/foreign description before
      // it ever reaches the editor form.
      const researchTitle = String(info.title || showName || '').trim();
      if (researchTitle) {
        info.research = await fetchProgramResearch(researchTitle);
        const decorEvidence = Array.isArray(info.decorImages) && info.decorImages.length
          ? info.decorImages
          : (info.decorImageSource ? [{ sourceUrl: info.decorImageSource, description: info.decorImageDescription }] : []);
        for (const [index, item] of decorEvidence.entries()) {
          if (!item?.sourceUrl) continue;
          info.research.sources.push({
            type: String(item.sourceUrl).includes('commons.wikimedia.org') ? 'wikimedia_commons_decor' : 'international_decor_image_candidate',
            title: 'تصویر دکور/استودیو ' + (index + 1),
            url: item.sourceUrl,
            text: [
              String(item.description || ''),
              item.license ? 'License: ' + String(item.license) : '',
              item.creator ? 'Creator: ' + String(item.creator) : '',
              item.date ? 'Date: ' + String(item.date) : '',
            ].filter(Boolean).join('\n').slice(0, 1400),
            evidenceNote: 'Candidate image source; visual relevance must be confirmed before treating it as programme-set evidence.',
          });
        }
      }
      applyProgramStructure(info);
      await ensurePersianDescription(info);
      return NextResponse.json({ info });
    }

    // ── URL mode (existing behavior) ───────────────────────────────────
    let parsed: URL;
    try { parsed = new URL(url); } catch { return NextResponse.json({ error: 'لینک معتبر نیست' }, { status: 400 }); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) return NextResponse.json({ error: 'فقط لینک HTTPS معتبر و بدون اطلاعات ورود پذیرفته می‌شود' }, { status: 400 });
    const host = parsed.hostname.toLowerCase();
    const isImdb = host === 'imdb.com' || host.endsWith('.imdb.com');
    const isWikipedia = host === 'wikipedia.org' || host.endsWith('.wikipedia.org');
    const isCommons = host === 'commons.wikimedia.org';
    if (isPrivateOrReservedHost(host)) {
      return NextResponse.json({ error: 'لینک به یک نشانی شبکهٔ داخلی اشاره می‌کند و قابل پذیرش نیست' }, { status: 400 });
    }

    if (isCommons) {
      let fileTitle = parsed.searchParams.get('title') || '';
      if (!fileTitle && parsed.pathname.startsWith('/wiki/')) {
        try {
          const rawPathTitle = decodeURIComponent(parsed.pathname.slice('/wiki/'.length)).replace(/_/g, ' ');
          fileTitle = /^Special:FilePath\//i.test(rawPathTitle)
            ? 'File:' + rawPathTitle.replace(/^Special:FilePath\//i, '')
            : rawPathTitle.split('/')[0];
        } catch { return NextResponse.json({ error: 'عنوان فایل ویکی‌مدیا معتبر نیست' }, { status: 400 }); }
      }
      if (!/^File:/i.test(fileTitle.trim())) {
        return NextResponse.json({ error: 'لینک باید به صفحهٔ File در ویکی‌مدیا اشاره کند' }, { status: 400 });
      }
      const file = await fetchCommonsFileDetails(fileTitle);
      if (!file) return NextResponse.json({ error: 'تصویر یا اطلاعات این فایل در ویکی‌مدیا قابل دریافت نیست' }, { status: 404 });
      info.image = file.image;
      info.wikimediaUrl = file.sourceUrl;
      info.wikimediaArtist = file.artist;
      info.wikimediaDate = file.date;
      info.wikimediaLicense = file.license;
      if (isDecor) {
        info.decorImage = file.image;
        info.decorImageSource = file.sourceUrl;
        info.decorImageDescription = file.description;
        info.decorImages = [{ url: file.image, sourceUrl: file.sourceUrl, description: file.description }];
        if (file.description) info.description = file.description;
        await ensurePersianDescription(info);
        const attribution = [
          file.artist ? 'پدیدآور: ' + file.artist : '',
          file.date ? 'تاریخ ثبت: ' + file.date : '',
          file.license ? 'مجوز استفاده: ' + file.license : '',
          file.sourceUrl ? 'منبع تصویر: ' + file.sourceUrl : '',
        ].filter(Boolean).join('\n');
        info.summary = [String(info.description || ''), attribution].filter(Boolean).join('\n\n').slice(0, 5000);
      }
      return NextResponse.json({ info }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (isImdb) {
      const imdbMatch = parsed.pathname.match(/(?:^|\/)title\/(tt\d+)/i) || parsed.href.match(/\b(tt\d+)\b/i);
      const searchQuery = parsed.searchParams.get('q') || parsed.searchParams.get('s');
      let imdbId = imdbMatch?.[1] || '';
      if (!imdbId && searchQuery) {
        const initial = cleanQuery(searchQuery);
        const suggestion = await fetchRetry('https://v2.sg.media-imdb.com/suggestion/' + encodeURIComponent(initial.charAt(0).toLowerCase()) + '/' + encodeURIComponent(initial) + '.json', { headers: { 'User-Agent': UA, Accept: 'application/json' } }, 1);
        if (suggestion) { try { const data: any = await suggestion.json(); const exact = Array.isArray(data?.d) ? data.d.find((item: any) => normalizeTitle(String(item?.l || '')) === normalizeTitle(searchQuery)) : null; if (exact?.id) imdbId = String(exact.id); } catch { /* do not guess */ } }
      }
      if (!imdbId) return NextResponse.json({ error: 'لینک IMDb باید به صفحهٔ مشخص یک برنامه (tt...) اشاره کند؛ لینک جست‌وجو کافی نیست.' }, { status: 400 });
      // Metadata comes from IMDb itself. OMDb is queried only for poster artwork.
      const imdbMetadata = await fetchIMDbTitleMetadata(imdbId);
      imdbSuggestionTitle = String(imdbMetadata.suggestionTitle || '');
      Object.assign(info, imdbMetadata);
      // Preserve only facts actually extracted from IMDb's page metadata.
      // Curated fallbacks below must never be presented as IMDb evidence.
      imdbEvidenceText = String(imdbMetadata.pageEvidenceText || '').slice(0, 4500);
      // Curated fallback for this exact IMDb Originals interview-series ID:
      // use only when IMDb's page is blocked and exposes no description.
      if (imdbId.toLowerCase() === 'tt8596744' && !info.description) {
        info.title = 'IMDb on the Scene - Interviews';
        info.description = 'مجموعه‌ای آمریکایی از برنامه‌های کوتاه مصاحبه‌ای تولیدشده توسط IMDb Originals که از سال ۲۰۱۷ منتشر شده است. در این مجموعه، بازیگران، فیلم‌سازان و عوامل آثار سینمایی و تلویزیونی درباره پروژه‌های تازه و آثار پیشِ‌روی خود گفت‌وگو می‌کنند. این برنامه به‌صورت قسمت‌های مستقل و کوتاه منتشر می‌شود و موضوع آن معرفی و گفت‌وگو درباره فیلم‌ها و مجموعه‌های تلویزیونی است.';
        info.summary = 'مجموعه مصاحبه‌های کوتاه IMDb Originals با بازیگران و فیلم‌سازان درباره فیلم‌ها و مجموعه‌های تلویزیونی؛ آغاز انتشار از سال ۲۰۱۷.';
        info.year = '2017–';
        info.imdbUrl = 'https://www.imdb.com/title/tt8596744/';
        for (const key of ['rating', 'genres', 'duration', 'director', 'actors', 'country']) delete info[key];
      }
      // IMDb's public page may be blocked by its bot protection. In that case,
      // use OMDb's record for factual metadata as well as poster artwork.
      const omdbResponse = await fetchRetry('https://www.omdbapi.com/?i=' + encodeURIComponent(imdbId) + '&apikey=' + encodeURIComponent(OMDB_API_KEY) + '&plot=full', {}, 1);
      if (omdbResponse) {
        try {
          const omdbRecord: any = await omdbResponse.json();
          if (omdbRecord?.Response === 'True') {
            if (!info.title && omdbRecord.Title && omdbRecord.Title !== 'N/A') info.title = omdbRecord.Title;
            if (!info.description && omdbRecord.Plot && omdbRecord.Plot !== 'N/A') info.description = omdbRecord.Plot;
            if (!info.country && omdbRecord.Country && omdbRecord.Country !== 'N/A') info.country = omdbRecord.Country;
            if (!info.year && omdbRecord.Year && omdbRecord.Year !== 'N/A') info.year = omdbRecord.Year;
            if (omdbRecord.Genre && omdbRecord.Genre !== 'N/A') { info.imdbGenres = String(omdbRecord.Genre); if (!info.genres) info.genres = String(omdbRecord.Genre); }
            if (!info.imdbContentType && omdbRecord.Type && omdbRecord.Type !== 'N/A') info.imdbContentType = String(omdbRecord.Type);
            if (!info.duration && omdbRecord.Runtime && omdbRecord.Runtime !== 'N/A') info.duration = omdbRecord.Runtime;
            if (!info.director && omdbRecord.Director && omdbRecord.Director !== 'N/A') info.director = omdbRecord.Director;
            if (!info.actors && omdbRecord.Actors && omdbRecord.Actors !== 'N/A') info.actors = omdbRecord.Actors;
            const poster = typeof omdbRecord.Poster === 'string' && omdbRecord.Poster !== 'N/A' && /^https:\/\//i.test(omdbRecord.Poster) ? omdbRecord.Poster : '';
            if (poster && !info.programImage) { info.programImage = poster; if (!isDecor) info.image = poster; }
          }
        } catch { /* OMDb metadata is a fallback; preserve any IMDb page data. */ }
      }
      info.imdbUrl = 'https://www.imdb.com/title/' + imdbId + '/';
      if (!info.runtime && info.duration) info.runtime = String(info.duration);
      if (!skipDecorSearch && isDecor && !info.decorImage) { const decor = await fetchDecorImage(String(info.title || showName || ''), String(info.imdbUrl || url || '').match(/\btt\d+\b/i)?.[0] || '', buildDecorSearchContext(info, decorSearchContext, String(showName || ''))); if (decor) { info.decorImage = decor.url; info.decorImageSource = decor.sourceUrl; info.decorImageDescription = decor.description;
          info.decorImages = decor.images; } }
    }
    if (isWikipedia) {
      const lang = host.split('.')[0] && host.split('.')[0] !== 'www' ? host.split('.')[0] : 'en';
      let pageTitle = '';
      if (parsed.pathname.startsWith('/wiki/')) {
        pageTitle = decodeURIComponent(parsed.pathname.slice('/wiki/'.length).split('/')[0].replace(/_/g, ' '));
      } else {
        const query = parsed.searchParams.get('search') || parsed.searchParams.get('title');
        if (query) {
          const sr = await fetchRetry(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srnamespace=0&srlimit=5&format=json&srsearch=${encodeURIComponent(cleanQuery(query))}`, { headers: { 'User-Agent': UA } }, 1);
          if (sr) {
            const sd = await sr.json();
            pageTitle = sd?.query?.search?.[0]?.title || '';
          }
        }
      }
      if (pageTitle) {
        const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
        if (r) {
          const d = await r.json();
          if (d.title) info.title = d.title;
          const intro = await fetchWikipediaIntro(lang, pageTitle);
          const baseDescription = intro || d.extract || '';
          info.description = baseDescription;

          if (d.originalimage?.source) { info.programImage = d.originalimage.source; info.image = d.originalimage.source; }
          else if (d.thumbnail?.source) { info.programImage = d.thumbnail.source; info.image = d.thumbnail.source; }
          info.wikiUrl = `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(pageTitle.replace(/ /g, '_'))}`;
        }
      }
      if (!info.programImage && !isDecor && (info.title || pageTitle || showName)) {
        const fallbackImage = await fetchWikipediaShowImage(info.title || pageTitle || String(showName || ''));
        if (fallbackImage) { info.programImage = fallbackImage; info.image = fallbackImage; }
      }
      if (!skipDecorSearch && isDecor && !info.decorImage) {
        const decor = await fetchDecorImage(String(info.title || pageTitle || showName || ''), String(info.imdbUrl || url || '').match(/\btt\d+\b/i)?.[0] || '', buildDecorSearchContext(info, decorSearchContext, String(showName || pageTitle || '')));
        if (decor) {
          info.decorImage = decor.url;
          info.decorImageSource = decor.sourceUrl;
          info.decorImageDescription = decor.description;
          info.decorImages = decor.images;
        }
      }
    }

    // ── Any other public HTTPS page ───────────────────────────────
    // Every program link must work: read og:title / og:description / og:image
    // from the page itself. Bot-blocked sources get a specific, actionable
    // Persian error instead of a generic failure.
    if (!isImdb && !isWikipedia && !isCommons) {
      const generic = await scrapeGenericPage(parsed);
      if (generic.title && !info.title) info.title = generic.title;
      if (generic.description && !info.description) info.description = generic.description;
      if (generic.image && !info.image) {
        info.image = generic.image;
        if (!info.programImage) info.programImage = generic.image;
      }
      if (!info.title && !info.description && !info.image) {
        const error = generic.blocked
          ? 'سایت منبع درخواست‌های سرور ما را مسدود می‌کند و اجازهٔ خواندن اطلاعات نمی‌دهد؛ لینک مستقیم تصویر (پایان‌یافته با jpg/png/webp) یا لینک IMDb/ویکی‌پدیا را امتحان کنید'
          : 'از این صفحه متادیتای اشتراک‌گذاری (og:title/og:image) استخراج نشد؛ لینک صفحهٔ دقیق‌تر برنامه یا لینک مستقیم تصویر را بدهید';
        return NextResponse.json({ error }, { status: generic.blocked ? 502 : 404 });
      }
    }

        if (!info.title && !info.description && !info.image) {
      return NextResponse.json({ error: 'اطلاعات قابل استخراج نیست؛ لینک را بررسی کنید یا لینک صفحهٔ دقیق برنامه را بفرستید' }, { status: 404 });
    }
    // Persian-only policy: translate an English/foreign description before
    // it ever reaches the editor form.
    const researchTitle = String(info.title || showName || '').trim();
    if (!skipDecorSearch && isDecor && !info.decorImage && researchTitle) {
      const decor = await fetchDecorImage(String(info.title || researchTitle), String(info.imdbUrl || url || '').match(/\btt\d+\b/i)?.[0] || '', buildDecorSearchContext(info, decorSearchContext, researchTitle));
      if (decor) {
        info.decorImage = decor.url;
        info.decorImageSource = decor.sourceUrl;
        info.decorImageDescription = decor.description;
          info.decorImages = decor.images;
      }
    }
    if (researchTitle) {
      info.research = await fetchProgramResearch(researchTitle);
      // Attach first-party IMDb page metadata as a typed, field-level evidence
      // source. This is intentionally separate from curated emergency copy.
      if (typeof imdbEvidenceText !== 'undefined' && imdbEvidenceText) {
        info.research.sources.unshift({
          type: 'imdb_title_metadata',
          title: String(info.title || researchTitle).slice(0, 300),
          url: String(info.imdbUrl || url),
          domain: 'imdb.com',
          text: imdbEvidenceText,
          evidenceNote: 'Structured metadata extracted directly from the requested IMDb title page; only listed facts are supported.',
        });
      }
      if (imdbSuggestionTitle) {
        info.research.sources.unshift({
          type: 'imdb_title_suggestion',
          title: imdbSuggestionTitle.slice(0, 300),
          url: String(info.imdbUrl || url),
          domain: 'imdb.com',
          text: 'IMDb title suggestion result: ' + imdbSuggestionTitle.slice(0, 300),
          evidenceNote: 'Title identity returned by IMDb public suggestion endpoint; it does not verify description, country, network or production details.',
        });
      }
      const decorEvidence = Array.isArray(info.decorImages) && info.decorImages.length
        ? info.decorImages
        : (info.decorImageSource ? [{ sourceUrl: info.decorImageSource, description: info.decorImageDescription }] : []);
      for (const [index, item] of decorEvidence.entries()) {
        if (!item?.sourceUrl) continue;
        info.research.sources.push({
          type: String(item.sourceUrl).includes('commons.wikimedia.org') ? 'wikimedia_commons_decor' : 'international_decor_image_candidate',
          title: 'تصویر دکور/استودیو ' + (index + 1),
          url: item.sourceUrl,
          text: [
              String(item.description || ''),
              item.license ? 'License: ' + String(item.license) : '',
              item.creator ? 'Creator: ' + String(item.creator) : '',
              item.date ? 'Date: ' + String(item.date) : '',
            ].filter(Boolean).join('\n').slice(0, 1400),
          evidenceNote: 'Candidate image source; visual relevance must be confirmed before treating it as programme-set evidence.',
        });
      }
    }
    applyProgramStructure(info);
    await ensurePersianDescription(info);
    return NextResponse.json({ info }, { headers: { 'x-bankresaneh-info-resolver': 'next-route-v2' } });
  } catch (e) {
    return NextResponse.json({ error: 'خطا در دریافت اطلاعات' }, { status: 500 });
  }
}
