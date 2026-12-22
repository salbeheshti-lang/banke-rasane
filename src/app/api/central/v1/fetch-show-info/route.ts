import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { fixZwnj } from '@/lib/persian-text';
import { inferProgramStructure } from '@/lib/program-structure';
import { translateWithGoogle } from '@/lib/translation-fallback';
import { translateFieldsWithFallback } from '@/lib/translation-pipeline';
import { containsCjkText, stripCjkText } from '@/lib/ai-output-sanitizer';
import { searchResearchSources, searchDecorResearchSources, searchPublicDecorFallbackSources, searchSearxngDecorFallbackSources, searchDecorImagesWithTavily } from '@/lib/research-provider-orchestrator';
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
    // Protect both the full title and its canonical form without media suffixes.
    const titleCore = cleanTitle.replace(/\s*\([^)]*\)\s*$/, '').trim();
    [...new Set([cleanTitle, titleCore])].sort((a, b) => b.length - a.length).forEach(protectText);
  }

  // Stable archive terminology: avoid literal Google renderings of common TV terms.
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
function normalizeDecorResearchText(value: unknown): string {
  return String(value || '').normalize('NFKC').toLocaleLowerCase()
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 1776))
    .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 1632))
    .replace(/2\s+شات/g, '2 shot').replace(/شات/g, 'shot')
    .replace(/[ي]/g, 'ی').replace(/[ك]/g, 'ک')
    .replace(/[\u200c\u200f\u202a-\u202e]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function hasExactProgrammeTitle(
  item: { title?: string; snippet?: string; url?: string; pageTitle?: string; pageText?: string },
  programmeTitle: string,
): boolean {
  const exactTitle = normalizeDecorResearchText(programmeTitle);
  if (!exactTitle || exactTitle.length < 3) return false;
  const evidence = normalizeDecorResearchText([item.title, item.snippet, item.url, item.pageTitle, item.pageText]
    .map(value => String(value || '')).join(' ').slice(0, 16000));
  return evidence.includes(exactTitle);
}

function isProgrammeSpecificDecorSource(
  item: { title?: string; snippet?: string; url?: string; pageTitle?: string; pageText?: string },
  programmeNames: string[],
): boolean {
  const rawEvidence = [item.title, item.snippet, item.url, item.pageTitle, item.pageText]
    .map(value => String(value || '')).join(' ').slice(0, 12000);
  const evidence = normalizeDecorResearchText(rawEvidence);
  const normalizedNames = [...new Set(programmeNames.map(normalizeDecorResearchText).filter(Boolean))];
  const celebrityTraitorsEdition = normalizedNames.some(name => /\bcelebrity\s+traitors?\b/i.test(name));
  const traitorsLocationEvidence = /\b(?:ardross\s+castle|round\s+table|cloister|banquet\s+hall|castle\s+interiors?|library)\b/i.test(rawEvidence);
  const franchiseIdentityMatch = celebrityTraitorsEdition &&
    /\bthe\s+traitors?\b/i.test(rawEvidence) && traitorsLocationEvidence;
  const identityMatch = normalizedNames.some(identity => {
    if (identity.length >= 3 && evidence.includes(identity)) return true;
    const tokens = identity.split(' ').filter(token => token.length > 1 && !['the', 'a', 'an', 'of'].includes(token));
    const matched = tokens.filter(token => evidence.includes(token)).length;
    return tokens.length >= 2 && matched >= Math.max(2, Math.ceil(tokens.length * 0.6));
  }) || franchiseIdentityMatch;
  const designEvidence = /(?:production design(?:er)?|set design|set decoration|set decorator|stage design|scenic design|scenography|art direction|set construction|studio design|studio set|set build|set dressing|set tour|studio tour|studio reveal|studio interior|studio interiors|soundstage|backdrop|props|lighting design|lighting rig|floor plan|studio layout|stage layout|spatial layout|visual concept|visual style|materials|fabrication|build process|installation|construction cost|design budget|screen wall|audience seating|camera layout|behind the scenes|filming location|location scout|طراحی تولید|طراح تولید|طراحی دکور|دکوراتور صحنه|طراحی صحنه|ساخت دکور|ساخت صحنه|معماری استودیو|فضای استودیو|نورپردازی|چیدمان صحنه|متریال|مصالح|هزینه ساخت|فرایند اجرا|پس زمینه صحنه|عناصر صحنه)/i.test(rawEvidence);
  return identityMatch && (designEvidence || franchiseIdentityMatch);
}

async function translateDecorFields(fields: Record<string, string>) {
  // Match the explicit "ترجمه به فارسی" action: free Google GTX only.
  // Avoid M2M100 chunk fan-out; the same Worker subrequest budget serves image discovery.
  return translateFieldsWithFallback(fields, async () => null, async () => null, translateWithGoogle);
}

async function ensurePersianDescription(info: Record<string, any>): Promise<void> {
  const description = typeof info?.description === 'string' ? info.description.trim() : '';
  const persianLetters = (description.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
  const latinLetters = (description.match(/[A-Za-z]/g) || []).length;
  const mostlyPersian = persianLetters > 0 && persianLetters >= latinLetters * 1.25;
  if (!description || (mostlyPersian && !containsCjkText(description))) return;

  const protectedInput = protectProgrammeTitle(description, String(info.title || ''));
  try {
    // Use the same Google -> Cloudflare M2M100 fallback pipeline as the
    // manual Persian-translation action. Previously this automatic metadata
    // path called Google alone, so it never reached the configured AI fallback.
    const result = await translateDecorFields({ description: protectedInput.text });
    const translated = String(result.translations.description || '').trim();
    if (translated && PERSIAN_RE.test(translated) && !containsCjkText(translated)
      && translated !== protectedInput.text.trim()) {
      info.description = fixZwnj(protectedInput.restore(translated));
      info.descriptionAutoTranslated = true;
      info.descriptionTranslationProvider = result.engine;
      delete info.descriptionTranslationError;
      return;
    }
  } catch (error) {
    console.warn('[fetch-show-info] Persian translation pipeline unavailable', error instanceof Error ? error.name : 'UnknownError');
  }

  // Translation failure is non-fatal: preserve readable source text and let
  // the user invoke the manual translation action later.
  info.description = stripCjkText(info.description);
  info.descriptionTranslationError = 'translation_unavailable';
}

async function ensurePersianProgrammeText(info: Record<string, any>): Promise<void> {
  await ensurePersianDescription(info);
  if (!String(info?.summary || '').trim()) return;
  const summaryDraft: Record<string, any> = { title: info.title, description: String(info.summary) };
  await ensurePersianDescription(summaryDraft);
  info.summary = String(summaryDraft.description || '').slice(0, 5000);
  if (summaryDraft.descriptionTranslationError) info.summaryTranslationError = summaryDraft.descriptionTranslationError;
  else if (summaryDraft.descriptionAutoTranslated) info.summaryAutoTranslated = true;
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
      if (!parameters.length || !/^infobox(?:\s|$)/i.test(parameters.shift()!.trim())) continue;
      for (const parameter of parameters) {
        const equals = parameter.indexOf('=');
        if (equals < 0) continue;
        const key = parameter.slice(0, equals).replace(/<!--([\s\S]*?)-->/g, '').trim();
        if (!/^(?:type|show\s*type|programme\s*type|program\s*type|genre|kind|گونه|نوع(?:\s*برنامه)?)$/i.test(key)) continue;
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
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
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
    const accepted = new Set(acceptedTitles.map(value => normalizeTitle(value)));
    const section = sections.find((item: any) => accepted.has(normalizeTitle(String(item?.line || ''))));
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
      .split(/\n\s*\n/)
      .map((paragraph: string) => stripWikipediaMarkup(paragraph))
      .filter(Boolean)
      .join('\n\n')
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
    const endDate = record?.endDate || record?.dateEnded || record?.endDatePublished;
    if (endDate) result.endYear = String(endDate).slice(0, 4);
    if (result.year && result.endYear && result.year !== result.endYear) result.year = result.year + '–' + result.endYear;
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
  ].filter(Boolean).join('\n').slice(0, 3000);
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
    const imageUrl = decodeHtml(match[1].replace(/\u0026/g, '&'));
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
  const selectedTerms = (Array.isArray(context.searchTerms) ? context.searchTerms : [])
    .map((value: unknown) => cleanQuery(String(value || '')).slice(0, 80)).filter(Boolean).slice(0, 8);
  if (selectedTerms.length) hints.push(...selectedTerms);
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
  if (!hints.length) hints.push('دکور', 'television programme studio set design', 'broadcast studio interior production design');
  else if (!hints.some((hint) => /(?:^|\s)دکور(?:$|\s)/.test(hint))) hints.unshift('دکور');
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
    // EIW publishes a dedicated Beast Games trap-door/scaffold project gallery.
    // Keep this source in the direct portfolio crawl so it remains available
    // without requiring an optional paid image-search provider.
    { name: 'EIW Beast Games', url: 'https://www.eiw.ca/beast-games' },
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
    { name: 'Getty Images', url: 'https://www.gettyimages.com/photos/' + q },
    { name: 'Alamy', url: 'https://www.alamy.com/search.html?qt=' + q },
    { name: 'Flickr', url: 'https://www.flickr.com/search/?text=' + q },
    { name: 'Shutterstock', url: 'https://www.shutterstock.com/search/' + q },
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

/**
 * Independent web-first decor research. This is a temporary analysis payload:
 * it never writes to the programme record or the user's decor gallery.
 */
async function fetchDecorWebResearch(title: string, context: Record<string, any> = {}, db?: any): Promise<{
  seasonCount: number | null;
  seasons: Array<{ number: number; premiereDate: string; endDate: string; label: string }>;
  strategy: 'latest_two_seasons' | 'long_running_timeline' | 'single_season' | 'season_count_unverified';
  analyzedSeasons: string[];
  trendSeasons: string[];
  sources: Array<{ title: string; url: string; excerpt: string; sourceType: string; seasonLabel: string }>;
  reviewCandidates: Array<{ title: string; url: string; domain: string; snippet: string; reason: string; status: 'needs_review' | 'unavailable' | 'unsafe' }>;
  searchTerms: string[];
  diagnostics: {
    seasonCatalogueFound: boolean; bingResponses: number; googleNewsResponses: number;
    bingCandidates: number; googleNewsCandidates: number; bingHtmlResponses: number; bingHtmlCandidates: number;
    duckDuckGoResponses: number; duckDuckGoCandidates: number; publisherPagesInspected: number;
    publisherPagesAccepted: number; rejectedLowTrust: number; rejectedFetch: number;
    rejectedTitleMismatch: number; rejectedNoDecorContext: number;
    imageCandidates?: number; imageSearchStatus?: string;
    researchProvider?: string; researchCacheHit?: boolean; researchFallbackUsed?: boolean; researchQuotaBlocked?: string[];
    researchProviderCandidates?: number; researchProviderConfigured?: string[]; researchProviderErrors?: string[];
  };
}> {
  const cleanTitle = cleanQuery(title);
  const titleVariants = [...new Set([cleanTitle, ...(Array.isArray(context.titleAliases) ? context.titleAliases : [])]
    .map((value) => cleanQuery(String(value || ''))).filter((value) => value.length >= 2))].slice(0, 4);
  const result = {
    seasonCount: null as number | null,
    seasons: [] as Array<{ number: number; premiereDate: string; endDate: string; label: string }>,
    strategy: 'season_count_unverified' as 'latest_two_seasons' | 'long_running_timeline' | 'single_season' | 'season_count_unverified',
    analyzedSeasons: [] as string[],
    trendSeasons: [] as string[],
    sources: [] as Array<{ title: string; url: string; excerpt: string; sourceType: string; seasonLabel: string }>,
    reviewCandidates: [] as Array<{ title: string; url: string; domain: string; snippet: string; reason: string; status: 'needs_review' | 'unavailable' | 'unsafe' }>,
    searchTerms: [] as string[],
    diagnostics: {
      seasonCatalogueFound: false, bingResponses: 0, googleNewsResponses: 0,
      bingCandidates: 0, googleNewsCandidates: 0, bingHtmlResponses: 0, bingHtmlCandidates: 0,
      duckDuckGoResponses: 0, duckDuckGoCandidates: 0, publisherPagesInspected: 0,
      publisherPagesAccepted: 0, rejectedLowTrust: 0, rejectedFetch: 0,
      rejectedTitleMismatch: 0, rejectedNoDecorContext: 0,
      researchProvider: 'none', researchCacheHit: false, researchFallbackUsed: false, researchQuotaBlocked: [] as string[],
      researchProviderCandidates: 0, researchProviderConfigured: [] as string[], researchProviderErrors: [] as string[],
    },
  };
  if (!cleanTitle) return result;

  const addReviewCandidate = (candidate: { title?: string; url?: string; snippet?: string }, reason: string, status: 'needs_review' | 'unavailable' | 'unsafe' = 'needs_review') => {
    const rawUrl = String(candidate.url || '').slice(0, 1200);
    let safeUrl = '';
    let domain = '';
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !isPrivateOrReservedHost(parsed.hostname)) {
        safeUrl = parsed.href;
        domain = parsed.hostname.toLowerCase();
      }
    } catch { /* retain title/reason without exposing an unsafe link */ }
    if (result.reviewCandidates.length >= 30) return;
    if (result.reviewCandidates.some((item) => item.url && item.url === safeUrl)) return;
    result.reviewCandidates.push({
      title: String(candidate.title || 'منبع بدون عنوان').slice(0, 260),
      url: safeUrl,
      domain,
      snippet: String(candidate.snippet || '').slice(0, 320),
      reason: reason.slice(0, 300),
      status: safeUrl ? status : 'unsafe',
    });
  };

  // TVmaze is used only as a season catalogue. A fuzzy title result is rejected.
  try {
    const endpoint = 'https://api.tvmaze.com/singlesearch/shows?q=' + encodeURIComponent(cleanTitle) + '&embed=seasons';
    const response = await fetch(endpoint, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const payload: any = await response.json();
      if (normalizeTitle(String(payload?.name || '')) === normalizeTitle(cleanTitle)) {
        const rawSeasons = Array.isArray(payload?._embedded?.seasons) ? payload._embedded.seasons : [];
        result.seasons = rawSeasons.flatMap((season: any) => {
          const number = Number(season?.number);
          if (!Number.isSafeInteger(number) || number < 1) return [];
          const premiereDate = String(season?.premiereDate || '');
          const endDate = String(season?.endDate || '');
          const years = [premiereDate, endDate].map(value => value.match(/\b(?:19|20)\d{2}\b/)?.[0]).filter(Boolean);
          const yearLabel = years.length ? ' (' + [...new Set(years)].join('–') + ')' : '';
          return [{ number, premiereDate, endDate, label: 'فصل ' + number + yearLabel }];
        }).sort((a: any, b: any) => a.number - b.number).slice(0, 40);
        if (result.seasons.length) {
          result.diagnostics.seasonCatalogueFound = true;
          result.seasonCount = result.seasons.length;
          const firstYear = Number(result.seasons[0].premiereDate.match(/\b(?:19|20)\d{2}\b/)?.[0] || 0);
          const lastSeason = result.seasons[result.seasons.length - 1];
          const lastYear = Number((lastSeason.endDate || lastSeason.premiereDate).match(/\b(?:19|20)\d{2}\b/)?.[0] || 0);
          const longRunning = result.seasons.length >= 8 || (firstYear > 0 && lastYear > 0 && lastYear - firstYear >= 10);
          if (longRunning) {
            result.strategy = 'long_running_timeline';
            const middle = result.seasons[Math.floor((result.seasons.length - 1) / 2)];
            result.trendSeasons = [...new Set([result.seasons[0].label, middle.label, lastSeason.label])];
            result.analyzedSeasons = [lastSeason.label];
          } else if (result.seasons.length === 1) {
            result.strategy = 'single_season';
            result.analyzedSeasons = [lastSeason.label];
            result.trendSeasons = [lastSeason.label];
          } else {
            result.strategy = 'latest_two_seasons';
            result.analyzedSeasons = result.seasons.slice(-2).map(season => season.label);
            result.trendSeasons = [...result.analyzedSeasons];
          }
          const seasonSummary = result.seasons.map(season => season.label).join('، ');
          const tvmazeUrl = String(payload?.url || ('https://www.tvmaze.com/shows/' + payload.id));
          result.sources.push({
            title: 'TVmaze — فهرست فصل‌ها',
            url: tvmazeUrl,
            excerpt: 'فهرست فصل‌های ثبت‌شده برای «' + cleanTitle + '»: ' + seasonSummary + '. تعداد فصل‌های ثبت‌شده: ' + result.seasonCount + '.',
            sourceType: 'season-catalogue',
            seasonLabel: '',
          });
        }
      }
    }
  } catch {
    // Season catalogue is optional; never substitute an unverified fuzzy match.
  }

  const seasonSearchTerms = result.strategy === 'long_running_timeline'
    ? result.trendSeasons.map(label => '"' + cleanTitle + '" "' + label.replace(/[()]/g, '') + '" set design decor filming location')
    : result.analyzedSeasons.map(label => '"' + cleanTitle + '" "' + label.replace(/[()]/g, '') + '" set design studio interior');
  const contextualHints = [...new Set([...(Array.isArray(context.searchTerms) ? context.searchTerms.map((value: unknown) => cleanQuery(String(value || ''))) : []), ...buildDecorSearchHints(context)].filter(Boolean))].slice(0, 4);
  const network = cleanQuery(String(context.network || ''));
  const country = cleanQuery(String(context.country || ''));
  const year = cleanQuery(String(context.year || ''));
  const primaryTitle = titleVariants[0] || cleanTitle;
  const programmeContext = [network, country, year].filter(Boolean).join(' ');
  // Search in the requested priority order: specialist design/build firms,
  // broadcast trade media, official broadcasters, then international portfolios.
  const specialistQueries = [
    '"' + primaryTitle + '" ("studio reveal" OR "behind the scenes" OR "new studio") ("studio set design" OR "stage layout" OR "visual style") ' + programmeContext,
    '"' + primaryTitle + '" ("set construction" OR "studio build" OR "scenic construction" OR installation) (materials OR fabrication OR architecture) ' + programmeContext,
    '"' + primaryTitle + '" ("lighting design" OR "LED wall" OR "set dressing" OR furniture OR "color palette") ' + programmeContext,
    '"' + primaryTitle + '" ("studio design budget" OR "set construction cost" OR "studio build cost" OR "production set budget") ' + programmeContext,
  ];
  const contextualQueries = titleVariants.slice(0, 2).flatMap((variant) => [
    '"' + variant + '" ' + (contextualHints[0] || 'television studio set design stage layout') + (year ? ' ' + year : ''),
    '"' + variant + '" ' + (network ? '"' + network + '" ' : '') + 'official press studio reveal behind the scenes',
    '"' + variant + '" ' + (country ? country + ' ' : '') + 'television set construction materials lighting studio',
  ]);
  result.searchTerms = [...specialistQueries, ...contextualQueries, ...seasonSearchTerms].slice(0, 8);
  const titleTokenSets = titleVariants.map((variant) =>
    normalizeTitle(variant).split(' ').filter(token => token.length > 1 && !['the', 'and', 'for', 'with', 'from', 'show', 'series', 'uk', 'us', 'tv', 'official'].includes(token))
  ).filter((tokens) => tokens.length > 0);
  const matchesTitle = (value: string) => {
    const normalized = normalizeTitle(value);
    return titleTokenSets.some((tokens) => {
      const matched = tokens.filter(token => normalized.includes(token)).length;
      return matched >= (tokens.length <= 2 ? tokens.length : Math.max(2, Math.ceil(tokens.length * 0.6)));
    });
  };
  const decorContext = /\b(?:studio|stage|set design|production design|set construction|set build|set dressing|fabrication|broadcast design|television design|studio reveal|studio makeover|new studio|interior|interior design|filming location|filming studio|scenography|television set|broadcast set|lighting design|decor|location|architecture|materials|floor plan|stage layout|studio layout|design concept|visual style|construction cost|studio budget|television production)\b|دکور|طراحی صحنه|طراحی تولید|طراحی و ساخت|ساخت دکور|اجرای دکور|ساخت صحنه|استودیو|لوکیشن|نورپردازی|متریال|مصالح|هزینه ساخت|چیدمان صحنه|پلان/i;

  const queries = result.searchTerms.slice(0, 8);
  const tavilyQueries = specialistQueries.slice(0, 4);

  const rssItems: Array<{ title: string; url: string; snippet: string; priority?: number }> = [];
  const requestedDecorTextProvider = context.decorTextProvider === 'pipeline' ? 'pipeline' : 'web';
  // Automatic decor completion uses the same explicit provider choice as the
  // manual text search. The API pipeline is Tavily first, then Serper only when
  // Tavily has no exact-title, programme-specific decor evidence. It never
  // silently mixes free-web results into that API lane.
  if (db && requestedDecorTextProvider === 'pipeline') {
    try {
      let providerSearch = await searchDecorResearchSources(db, tavilyQueries.length ? tavilyQueries : [cleanTitle + ' television studio set design'], 'tavily');
      const tavilyHasUsableTitleMatch = providerSearch.items.some((item: any) =>
        hasExactProgrammeTitle(item, cleanTitle) && isProgrammeSpecificDecorSource(item, [cleanTitle]));
      if (!tavilyHasUsableTitleMatch) {
        const serperSearch = await searchDecorResearchSources(db, tavilyQueries.length ? tavilyQueries : [cleanTitle + ' television studio set design'], 'serper');
        if (serperSearch.items.length || serperSearch.configuredProviders.length) providerSearch = serperSearch;
      }
      result.diagnostics.researchProvider = providerSearch.provider;
      result.diagnostics.researchCacheHit = providerSearch.cached;
      result.diagnostics.researchFallbackUsed = providerSearch.fallbackUsed;
      result.diagnostics.researchQuotaBlocked = providerSearch.quotaBlocked;
      result.diagnostics.researchProviderConfigured = providerSearch.configuredProviders;
      result.diagnostics.researchProviderErrors = providerSearch.providerErrors;
      for (const item of providerSearch.items) {
        if (!/^https:\/\//i.test(item.url)) continue;
        const searchText = item.title + ' ' + item.snippet;
        const titleMatch = matchesTitle(searchText);
        const decorMatch = decorContext.test(searchText);
        if (titleMatch) result.diagnostics.researchProviderCandidates = (result.diagnostics.researchProviderCandidates || 0) + 1;
        if (!rssItems.some(existing => existing.url === item.url)) {
          rssItems.push({ title: item.title, url: item.url, snippet: item.snippet, priority: (titleMatch ? 4 : 0) + (decorMatch ? 2 : 0) });
        }
      }
    } catch (error) {
      result.diagnostics.researchProviderErrors = [String(error).slice(0, 160)];
    }
  } else {
    result.diagnostics.researchProvider = 'free-web';
  }
  if (requestedDecorTextProvider === 'web' && rssItems.filter(item => matchesTitle(item.title + ' ' + item.snippet)).length < 3) await Promise.all(queries.map(async query => {
    try {
      const endpoint = 'https://www.bing.com/search?format=rss&count=8&q=' + encodeURIComponent(query);
      const response = await fetch(endpoint, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept': 'application/rss+xml, application/xml, text/xml' },
        signal: AbortSignal.timeout(5500),
      });
      if (!response.ok) return;
      result.diagnostics.bingResponses += 1;
      const xml = (await response.text()).slice(0, 120000);
      for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
        const field = (name: string) => {
          const raw = match[1].match(new RegExp('<' + name + '>([\\s\\S]*?)<\\/' + name + '>', 'i'))?.[1] || '';
          return decodeHtml(raw.replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/<[^>]*>/g, ' ').trim());
        };
        const item = { title: field('title'), url: field('link'), snippet: field('description') };
        if (!item.url || !matchesTitle(item.title + ' ' + item.snippet)) continue;
        if (!/^https:\/\//i.test(item.url)) continue;
        if (!rssItems.some(existing => existing.url === item.url)) {
          rssItems.push(item);
          result.diagnostics.bingCandidates += 1;
        }
      }
    } catch {
      // A search engine failure is isolated; other queries may still succeed.
    }
  }));

  // Bing RSS can return HTTP 200 with an empty feed from Worker egress. Use Google News RSS
  // as a no-key fallback, then inspect the publisher page before accepting any evidence.
  if (requestedDecorTextProvider === 'web' && rssItems.filter(item => matchesTitle(item.title + ' ' + item.snippet)).length < 3) {
    const googleNewsQueries = queries.slice(0, 3);
    await Promise.all(googleNewsQueries.map(async query => {
      try {
        const endpoint = 'https://news.google.com/rss/search?q=' + encodeURIComponent(query) + '&hl=en-US&gl=US&ceid=US:en';
        const response = await fetchRetry(endpoint, {
          headers: { 'User-Agent': BROWSER_UA, 'Accept': 'application/rss+xml, application/xml, text/xml' },
          signal: AbortSignal.timeout(6500),
        }, 0);
        if (!response?.ok) return;
        result.diagnostics.googleNewsResponses += 1;
        const xml = (await response.text()).slice(0, 140000);
        for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
          const field = (name: string) => {
            const raw = match[1].match(new RegExp('<' + name + '>([\\s\\S]*?)<\\/' + name + '>', 'i'))?.[1] || '';
            return decodeHtml(raw.replace(/^<!\[CDATA\[|\]\]>$/g, '').replace(/<[^>]*>/g, ' ').trim());
          };
          const item = { title: field('title'), url: field('link'), snippet: [field('description'), field('source')].filter(Boolean).join(' — ') };
          if (!item.url || !matchesTitle(item.title + ' ' + item.snippet) || !/^https:\/\//i.test(item.url)) continue;
          if (!rssItems.some(existing => existing.url === item.url)) {
            rssItems.push(item);
            result.diagnostics.googleNewsCandidates += 1;
          }
        }
      } catch {
        // Google News is a fallback only; a single blocked query must not abort research.
      }
    }));
  }
  // Search-engine RSS feeds are frequently empty or blocked from Worker egress.
  // Fall back to public HTML result pages, then inspect publisher pages using the
  // same title, trust and decor-context checks used for RSS candidates.
  if (requestedDecorTextProvider === 'web' && rssItems.filter(item => matchesTitle(item.title + ' ' + item.snippet)).length < 3) {
    const fallbackQueries = queries.slice(0, 3);
    await Promise.all(fallbackQueries.map(async query => {
      try {
        const endpoint = 'https://www.bing.com/search?q=' + encodeURIComponent(query) + '&count=10';
        const response = await fetchRetry(endpoint, {
          headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.8' },
          signal: AbortSignal.timeout(7000),
        }, 0);
        if (!response?.ok) return;
        result.diagnostics.bingHtmlResponses += 1;
        const html = (await response.text()).slice(0, 1_500_000);
        const blocks = [...html.matchAll(/<li\b[^>]*class=["'][^"']*\bb_algo\b[^"']*["'][\s\S]*?<\/li>/gi)];
        for (const block of blocks) {
          const anchor = block[0].match(/<h2[^>]*>\s*<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
          if (!anchor) continue;
          let resultUrl = decodeHtml(anchor[1]).trim();
          try {
            const parsedResultUrl = new URL(resultUrl);
            if (/(^|\.)bing\.com$/i.test(parsedResultUrl.hostname)) {
              const encodedDestination = parsedResultUrl.searchParams.get('u') || '';
              if (!encodedDestination.startsWith('a1')) continue;
              const base64Url = encodedDestination.slice(2).replace(/-/g, '+').replace(/_/g, '/');
              const paddedBase64 = base64Url.padEnd(Math.ceil(base64Url.length / 4) * 4, '=');
              const decodedDestination = atob(paddedBase64);
              if (!/^https:\/\//i.test(decodedDestination)) continue;
              resultUrl = decodedDestination;
            }
          } catch { continue; }
          const item = {
            title: decodeHtml(anchor[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()),
            url: resultUrl,
            snippet: decodeHtml((block[0].match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()),
          };
          if (!item.url || !matchesTitle(item.title + ' ' + item.snippet) || !/^https:\/\//i.test(item.url)) continue;
          if (!rssItems.some(existing => existing.url === item.url)) {
            rssItems.push(item);
            result.diagnostics.bingHtmlCandidates += 1;
          }
        }
      } catch {
        // Continue with the independent DuckDuckGo HTML fallback.
      }
    }));
  }

  if (requestedDecorTextProvider === 'web' && rssItems.filter(item => matchesTitle(item.title + ' ' + item.snippet)).length < 3) {
    const fallbackQueries = queries.slice(0, 3);
    await Promise.all(fallbackQueries.map(async query => {
      try {
        const endpoint = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
        const response = await fetchRetry(endpoint, {
          headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.8' },
          signal: AbortSignal.timeout(7000),
        }, 0);
        if (!response?.ok) return;
        result.diagnostics.duckDuckGoResponses += 1;
        const html = (await response.text()).slice(0, 1_500_000);
        const anchors = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)];
        for (const match of anchors) {
          const tag = match[0].match(/^<a\b[^>]*>/i)?.[0] || '';
          if (!/result__a/i.test(tag)) continue;
          const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1] || '';
          const title = decodeHtml(match[0].replace(/^<a\b[^>]*>/i, '').replace(/<\/a>$/i, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
          let url = decodeHtml(href).trim();
          try {
            const parsed = new URL(url, 'https://html.duckduckgo.com');
            const redirect = parsed.searchParams.get('uddg');
            if (redirect) url = redirect;
            else url = parsed.href;
          } catch { continue; }
          const tail = html.slice((match.index || 0) + match[0].length, (match.index || 0) + match[0].length + 1000);
          const snippetMatch = tail.match(/class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
          const snippet = decodeHtml((snippetMatch?.[1] || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
          if (!url || !matchesTitle(title + ' ' + snippet) || !/^https:\/\//i.test(url)) continue;
          if (!rssItems.some(existing => existing.url === url)) {
            rssItems.push({ title, url, snippet });
            result.diagnostics.duckDuckGoCandidates += 1;
          }
        }
      } catch {
        // A blocked HTML endpoint is isolated and does not abort research.
      }
    }));
  }

  console.info('[fetch-show-info] decor_web_search_results', {
    tavily: result.diagnostics.researchProviderCandidates,
    researchProvider: result.diagnostics.researchProvider,
    bingRss: result.diagnostics.bingCandidates,
    googleNewsRss: result.diagnostics.googleNewsCandidates,
    bingHtml: result.diagnostics.bingHtmlCandidates,
    duckDuckGoHtml: result.diagnostics.duckDuckGoCandidates,
    acceptedCandidates: rssItems.length,
  });

  rssItems.sort((a, b) => Number((b as any).priority || 0) - Number((a as any).priority || 0));
  const pages = await Promise.all(rssItems.slice(0, 16).map(async candidate => {
    result.diagnostics.publisherPagesInspected += 1;
    try {
      const pageUrl = new URL(candidate.url);
      const isPublicSocialPage = /(^|\.)instagram\.com$|(^|\.)facebook\.com$/.test(pageUrl.hostname.toLowerCase());
      if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname) ||
          (isLowTrustDecorSourceHost(pageUrl.hostname) && !isPublicSocialPage)) {
        result.diagnostics.rejectedLowTrust += 1;
        addReviewCandidate(candidate, 'دامنه کم‌اعتماد یا نامعتبر است؛ برای تصمیم انسانی نمایش داده می‌شود و به‌عنوان شاهد پذیرفته نشده است.');
        return null;
      }
      const response = await fetch(pageUrl.href, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.8' },
        signal: AbortSignal.timeout(6000),
        redirect: 'follow',
      });
      if (!response.ok) { result.diagnostics.rejectedFetch += 1; addReviewCandidate(candidate, 'صفحه ناشر دریافت نشد؛ وضعیت HTTP ' + response.status + '. ', 'unavailable'); return null; }
      const finalUrl = new URL(response.url || pageUrl.href);
      if (finalUrl.protocol !== 'https:' || isPrivateOrReservedHost(finalUrl.hostname)) { addReviewCandidate(candidate, 'تغییر مسیر به مقصد ناامن یا غیر HTTPS شناسایی شد؛ لینک قابل بازکردن نیست.', 'unsafe'); return null; }
      const html = (await response.text()).slice(0, 1_200_000);
      const title = decodeHtml((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || candidate.title).replace(/<[^>]*>/g, ' ')).slice(0, 260);
      const description = decodeHtml(
        html.match(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']*)["']/i)?.[1] ||
        html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["'](?:description|og:description)["']/i)?.[1] || '',
      ).slice(0, 320);
      const visible = decodeHtml(html
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style|noscript|svg|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/[\t\r\n]+/g, ' ')
      ).replace(/\s+/g, ' ').trim().slice(0, 5000);
      const evidence = [title, description, candidate.snippet, visible].filter(Boolean).join(' ');
      if (!matchesTitle(evidence)) { result.diagnostics.rejectedTitleMismatch += 1; addReviewCandidate({ ...candidate, title, snippet: [description, candidate.snippet].filter(Boolean).join(' — ') }, 'عنوان یا هویت برنامه با شواهد صفحه به‌اندازه کافی تطبیق ندارد.'); return null; }
      if (!decorContext.test(evidence)) { result.diagnostics.rejectedNoDecorContext += 1; addReviewCandidate({ ...candidate, title, snippet: [description, candidate.snippet, visible.slice(0, 500)].filter(Boolean).join(' — ') }, 'شاهد کافی درباره استودیو، صحنه یا طراحی دکور در صفحه پیدا نشد.'); return null; }
      const seasonMatch = evidence.match(/\b(?:season|series)\s*(\d{1,2})\b/i);
      const seasonLabel = seasonMatch ? 'فصل ' + seasonMatch[1] : '';
      const year = evidence.match(/\b(?:19|20)\d{2}\b/)?.[0] || '';
      const decorMatch = decorContext.exec(visible);
      const relevantExcerpt = decorMatch ? visible.slice(Math.max(0, decorMatch.index - 350), decorMatch.index + 1250) : visible.slice(0, 1250);
      const excerpt = [description, candidate.snippet, relevantExcerpt].filter(Boolean).join(' ').slice(0, 1600);
      return {
        title: title || candidate.title,
        url: finalUrl.href,
        excerpt: (year ? 'سال/دورهٔ اشاره‌شده: ' + year + '. ' : '') + excerpt,
        sourceType: 'web-article',
        seasonLabel,
      };
    } catch {
      result.diagnostics.rejectedFetch += 1;
      addReviewCandidate(candidate, 'دریافت یا پردازش صفحه ناشر با خطا یا مهلت زمانی مواجه شد.', 'unavailable');
      return null;
    }
  }));
  for (const source of pages) {
    if (!source || result.sources.some(existing => existing.url === source.url)) continue;
    result.sources.push(source);
    result.diagnostics.publisherPagesAccepted += 1;
    if (result.sources.length >= 8) break;
  }
  return result;
}


async function fetchDecorImage(title: string, expectedImdbId = '', searchContext: Record<string, any> = {}): Promise<(DecorImageCandidate & { images: DecorImageCandidate[] }) | null> {
  const query = cleanQuery(title);
  const imdbId = /^tt\d+$/i.test(expectedImdbId) ? expectedImdbId.toLowerCase() : '';
  const searchHints = buildDecorSearchHints(searchContext);
  const candidateLimit = 20;
  const maxCandidates = Math.min(candidateLimit, Math.max(1, Number(searchContext.maxCandidates) || candidateLimit));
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
    // Manual image searches must match the exact programme identity; franchise
    // location references are reserved for the separate automatic research flow.
    if (String(searchContext.manualSearchQuery || '').trim()) return false;
    const celebrityTraitorsQuery = queryVariants.some(value => /\bcelebrity\b/i.test(value) && /\btraitors?\b/i.test(value));
    const franchiseAndLocation = /\bthe\s+traitors?\b/i.test(normalized) &&
      /\bardross\b|\bcastle\b/i.test(normalized);
    return celebrityTraitorsQuery && franchiseAndLocation;
  };
  if (!queryVariants.length || (tokens.length === 0 && searchContext.exactBingImagesOnly !== true)) return null;
  const year = String(searchContext.year || '').match(/\b(?:19|20)\d{2}\b/)?.[0] || '';
  const country = cleanQuery(String(searchContext.country || '')).slice(0, 50);

  // Collect a bounded set of verified web image candidates instead of returning the first hit.
  // Search results are only candidates: programme title and studio/set context
  // must both be present in file metadata or inspected page metadata.
  const candidates: DecorImageCandidate[] = [];
  const posterMode = searchContext.posterMode === true;
  const seen = new Map<string, number>();
  const normalizeDecorImageUrl = (raw: string) => {
    try {
      const url = new URL(raw);
      url.hash = '';
      for (const key of [...url.searchParams.keys()]) {
        if (/^(?:utm_.+|fbclid|gclid|igshid|igsh|ref_src|mc_cid|mc_eid|feature)$/i.test(key)) url.searchParams.delete(key);
      }
      return url.href;
    } catch { return raw; }
  };
  let inspectedImageSourcePages = 0;
  const addCandidate = (candidate: DecorImageCandidate | null) => {
    if (!candidate || (posterMode && candidate.candidateType !== 'poster')) return;
    const normalizedCandidateUrl = normalizeDecorImageUrl(candidate.url);
    const existingIndex = seen.get(normalizedCandidateUrl);
    if (existingIndex !== undefined) {
      const existing = candidates[existingIndex];
      if (existing && existing.searchSection === 'overview' && candidate.searchSection && candidate.searchSection !== 'overview') existing.searchSection = candidate.searchSection;
      return;
    }
    if (candidates.length >= maxCandidates) return;
    if (searchContext.exactBingImagesOnly === true && !String(candidate.sourceUrl || '').trim()) {
      seen.set(normalizedCandidateUrl, candidates.length);
      candidates.push({ ...candidate, candidateType: candidate.candidateType || 'decor', searchSection: candidate.searchSection || inferDecorImageSection(candidate.description) });
      return;
    }
    if (fastMode) {
      const providerImageCandidate = /^(?:tavily|serper)-images$/.test(String((candidate as any).provider || ''));
      // Tavily may return an image URL without a publisher-page URL. The
      // preloaded-candidate validator has already checked its own title and
      // decor description; keep it reviewable without scraping the image URL.
      if (!String(candidate.sourceUrl || '').trim() && providerImageCandidate) {
        seen.set(normalizedCandidateUrl, candidates.length);
        candidates.push({ ...candidate, candidateType: candidate.candidateType || 'decor', searchSection: candidate.searchSection || inferDecorImageSection(candidate.description) });
        return;
      }
      try {
        const candidateHost = new URL(candidate.sourceUrl).hostname.toLowerCase();
        const isPublicSocialPage = /(^|\.)instagram\.com$|(^|\.)facebook\.com$/.test(candidateHost);
        const isReferenceImageArchive = /(^|\.)((?:pinterest|behance|gettyimages|shutterstock|alamy|flickr))\.com$/.test(candidateHost);
        // Reference-image archives may supply visual candidates; unknown or restricted licenses never imply republishing permission.
        if (searchContext.exactBingImagesOnly !== true && isLowTrustDecorSourceHost(candidateHost) && !(searchContext.allowSocialSources === true && isPublicSocialPage) && !providerImageCandidate && !isReferenceImageArchive) return;
      } catch { return; }
    }
    seen.set(normalizedCandidateUrl, candidates.length);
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
      const providerImageCandidate = /^(?:tavily|serper)-images$/.test(String(raw?.provider || ''));
      const exactProviderQuery = providerImageCandidate &&
        !!String(searchContext.manualSearchQuery || '').trim() &&
        queryVariants.some(alias => normalizeTitle(String(searchContext.manualSearchQuery || '')).includes(normalizeTitle(alias)));
      const queryHasDecorIntent = /\b(?:studio|stage|set|decor|interior|production design|set decoration|lighting|furniture|floor plan|behind the scenes|art department)\b/i.test(String(searchContext.manualSearchQuery || ''));
      // Provider image endpoints already ranked these candidates against the
      // exact programme + décor query. Avoid twelve extra publisher fetches and
      // do not reject a good image merely because its caption omits the title.
      if (!providerImageCandidate && sourceUrl && (!matchesProgrammeTitle(evidence) || !decorContextPattern.test(evidence)) && inspectedImageSourcePages < 12) {
        inspectedImageSourcePages += 1;
        const sourcePage = await scrapeGenericPage(sourceUrl, 6000, 0);
        if (!sourcePage.blocked) pageEvidence = [sourcePage.title, sourcePage.description, sourcePage.text].filter(Boolean).join(' ');
      }
      const verifiedEvidence = evidence + ' ' + pageEvidence;
      const titleMatched = matchesProgrammeTitle(verifiedEvidence) || exactProviderQuery;
      const decorContext = decorContextPattern.test(verifiedEvidence) || (exactProviderQuery && queryHasDecorIntent);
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
  // user's exact query. In exact mode Bing's query ranking is the relevance filter; only obvious non-photo assets are removed.
  const manualSearchQuery = cleanQuery(String(searchContext.manualSearchQuery || '')).slice(0, 1000);
  const programmeTitleIncluded = queryVariants.some(alias => normalizeTitle(manualSearchQuery).includes(normalizeTitle(alias)));
  const titleIndex = queryVariants[0] ? manualSearchQuery.toLocaleLowerCase().indexOf(queryVariants[0].toLocaleLowerCase()) : -1;
  const manualRemainder = titleIndex >= 0
    ? (manualSearchQuery.slice(0, titleIndex) + ' ' + manualSearchQuery.slice(titleIndex + queryVariants[0].length)).replace(/["']/g, ' ').replace(/\s+/g, ' ').trim()
    : manualSearchQuery;
  const titleScopedManualQuery = searchContext.exactBingImagesOnly === true
    ? manualSearchQuery
    : manualSearchQuery
      ? ['"' + queryVariants[0] + '"', manualRemainder].filter(Boolean).join(' ')
      : (programmeTitleIncluded ? manualSearchQuery : [queryVariants[0], manualSearchQuery].filter(Boolean).join(' '));
  const effectiveManualSearchQuery = posterMode
    ? (titleScopedManualQuery || (queryVariants[0] + ' official programme poster key art cover')).slice(0, 1000)
    : (titleScopedManualQuery || [queryVariants[0], searchContext.format, searchContext.category, searchHints[0], 'television studio set design'].filter(Boolean).join(' ')).slice(0, 1000);
  const automaticSearchQuery = effectiveManualSearchQuery || cleanQuery([
    queryVariants[0], searchContext.format, searchContext.category, searchHints[0],
    searchContext.network, searchContext.country, year,
  ].filter(Boolean).join(' ')).slice(0, 320);
  const exactBingManualMode = searchContext.exactBingImagesOnly === true && !!manualSearchQuery;
  const skipLegacySearch = searchContext.skipLegacySearch === true || exactBingManualMode;
  const directSpecialistPromise = pageOnly ? Promise.resolve([] as DecorImageCandidate[]) : fetchDirectSpecialistDecorSources(queryVariants, automaticSearchQuery, matchesProgrammeTitle);
  const duckDuckGoPromise = pageOnly || skipLegacySearch ? Promise.resolve([] as DecorImageCandidate[]) : fetchDuckDuckGoDecorSources(queryVariants, automaticSearchQuery, matchesProgrammeTitle);
  if (!pageOnly && effectiveManualSearchQuery && (exactBingManualMode || !skipLegacySearch)) {
    // Bing Images pages contain roughly 35 cards. first=1 and first=36
    // request the first and second result pages in the original ranking.
    let bingPagesFetched = 0;
    let bingCardsRead = 0;
    const bingErrors: string[] = [];
    const exactBingImageQueries = [...new Set([
      effectiveManualSearchQuery,
      'site:instagram.com ' + effectiveManualSearchQuery + ' (set decoration OR studio OR stage OR behind the scenes)',
      'site:facebook.com ' + effectiveManualSearchQuery + ' (set decoration OR studio OR stage OR behind the scenes)',
    ])];
    for (let imageQueryIndex = 0; imageQueryIndex < exactBingImageQueries.length && candidates.length < maxCandidates; imageQueryIndex += 1) {
      const bingImageQuery = exactBingImageQueries[imageQueryIndex];
      const bingCandidatesBeforeQuery = candidates.length;
      const bingLaneLimit = maxCandidates;
      for (const [pageNumber, first] of [[1, 1], [2, 36]] as const) {
      if (candidates.length - bingCandidatesBeforeQuery >= bingLaneLimit) break;
      try {
        const endpoint = 'https://www.bing.com/images/search?q=' + encodeURIComponent(bingImageQuery) + '&form=HDRSC3&first=' + first;
        const response = await fetchRetry(endpoint, {
          headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(10000),
        }, 1);
        if (!response) { bingErrors.push('BING_IMAGES_PAGE_' + pageNumber + '_UNAVAILABLE'); continue; }
        bingPagesFetched += 1;
        const html = (await response.text()).slice(0, 3000000);
        const preferredCards = [...html.matchAll(/<a\b[^>]*class=["'][^"']*\biusc\b[^"']*["'][^>]*>/gi)];
        const preferredWithMetadata = preferredCards.filter(match => /\bm=["']/i.test(match[0]));
        // Bing sometimes changes the wrapper/class while keeping its image
        // metadata attribute. Fall back to any result tag carrying that payload.
        const metadataCards = preferredWithMetadata.length ? preferredWithMetadata :
          [...html.matchAll(/<[a-z][^>]*\bm=["'][^"']+["'][^>]*>/gi)];
        const cards = [...new Map(metadataCards.map(match => [match[0], match])).values()];
        if (!cards.length) bingErrors.push('BING_IMAGES_PAGE_' + pageNumber + '_NO_RESULT_METADATA');
        for (const match of cards) {
          const raw = match[0].match(/\bm=["']([^"']+)["']/i)?.[1];
          if (!raw) continue;
          try {
            const metadata = JSON.parse(decodeHtml(raw));
            const imageUrl = new URL(String(metadata.murl || metadata.imgurl || metadata.mediaUrl || ''));
            const rawSource = String(metadata.purl || metadata.sourceUrl || metadata.pageUrl || '').trim();
            const sourceUrl = rawSource ? new URL(rawSource) : null;
            if (imageUrl.protocol !== 'https:' || isPrivateOrReservedHost(imageUrl.hostname) ||
                (sourceUrl && (sourceUrl.protocol !== 'https:' || isPrivateOrReservedHost(sourceUrl.hostname)))) continue;
            const metadataText = String([metadata.t, metadata.desc, metadata.alt, sourceUrl?.href].filter(Boolean).join(' ')).trim();
            const imagePath = decodeURIComponent(imageUrl.pathname);
            if (/\b(?:logo|favicon|avatar|icon|sprite|tracking)\b/i.test(metadataText + ' ' + imagePath)) continue;
            const queryHasExactProgrammeTitle = queryVariants.some(alias =>
              normalizeTitle(effectiveManualSearchQuery).includes(normalizeTitle(alias))
            );
            if (!queryHasExactProgrammeTitle || !sourceUrl) continue;
            let sourceEvidence = metadataText;
            if ((!matchesProgrammeTitle(sourceEvidence) || !/\b(?:studio|stage|set|decor|interior|production design|set decoration|filming|lighting|furniture)\b/i.test(sourceEvidence)) && inspectedImageSourcePages < 16) {
              inspectedImageSourcePages += 1;
              const page = await scrapeGenericPage(sourceUrl, 6000, 0);
              if (!page.blocked) sourceEvidence += ' ' + [page.title, page.description, page.text].filter(Boolean).join(' ');
            }
            const relevantImage = matchesProgrammeTitle(sourceEvidence) &&
              /\b(?:studio|stage|set|decor|interior|production design|set decoration|filming|lighting|furniture|behind the scenes|art department)\b|دکور|صحنه|استودیو/i.test(sourceEvidence);
            if (!relevantImage) continue;
            addCandidate({
              url: imageUrl.href, candidateType: 'decor', sourceUrl: sourceUrl.href,
              description: [metadata.t, metadata.desc, metadata.alt, 'Bing Images page ' + pageNumber].filter(Boolean).join(' — ').slice(0, 1200),
              licenseStatus: 'unknown', license: 'مجوز بازنشر از منبع تصویر تأیید نشده است',
              searchSection: inferDecorImageSection(effectiveManualSearchQuery), provider: 'bing-images',
            } as DecorImageCandidate);
            bingCardsRead += 1;
          } catch { /* malformed Bing image metadata */ }
          if (candidates.length - bingCandidatesBeforeQuery >= bingLaneLimit) break;
        }
      } catch (error) {
        bingErrors.push('BING_IMAGES_QUERY_' + (imageQueryIndex + 1) + '_PAGE_' + pageNumber + '_ERROR:' + String(error instanceof Error ? error.message : error).slice(0, 100));
      }
      }
    }
    const bingDiagnostics = {
      provider: 'bing-images', query: effectiveManualSearchQuery, queries: exactBingImageQueries,
      pagesPerQuery: 2, pagesRequested: exactBingImageQueries.length * 2,
      pagesFetched: bingPagesFetched, imageCardsRead: bingCardsRead,
      candidates: candidates.length, errors: bingErrors,
    };
    if (searchContext.searchDiagnosticsTarget && typeof searchContext.searchDiagnosticsTarget === 'object') {
      searchContext.searchDiagnosticsTarget.decorBingImageDiagnostics = bingDiagnostics;
    }
    console.info('[fetch-show-info] exact_bing_images', bingDiagnostics);
  }
  // Google Images is a second independent visual index. Search the exact
  // phrase and public Instagram/Facebook indexes, then merge into the same
  // twenty-result review window.
  if (!pageOnly && effectiveManualSearchQuery) {
    const googleImageQueries = [...new Set([
      effectiveManualSearchQuery,
      'site:instagram.com ' + effectiveManualSearchQuery + ' (set decoration OR studio OR stage OR behind the scenes)',
      'site:facebook.com ' + effectiveManualSearchQuery + ' (set decoration OR studio OR stage OR behind the scenes)',
    ])];
    let googleCandidatesAccepted = 0;
    const googleDiagnostics: any = { provider: 'google-images', query: effectiveManualSearchQuery, queries: googleImageQueries, pagesRequested: googleImageQueries.length, pagesFetched: 0, imageCardsRead: 0, candidates: 0, errors: [] as string[] };
    for (let queryIndex = 0; queryIndex < googleImageQueries.length; queryIndex += 1) {
      const googleQuery = googleImageQueries[queryIndex];
      try {
        const endpoint = 'https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(googleQuery) + '&num=20';
        const response = await fetchRetry(endpoint, {
          headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(9000),
          onHttpError: (details: any) => {
            if (details.status === 429) {
              googleDiagnostics.rateLimited = true;
              googleDiagnostics.retryAfterSeconds = details.retryAfterSeconds;
              googleDiagnostics.retryAt = details.retryAt;
              googleDiagnostics.errors.push('GOOGLE_IMAGES_HTTP_429');
            } else googleDiagnostics.errors.push('GOOGLE_IMAGES_HTTP_' + details.status);
          },
        }, 0);
        if (!response?.ok) {
          if (!googleDiagnostics.rateLimited) googleDiagnostics.errors.push('GOOGLE_IMAGES_QUERY_' + queryIndex + '_UNAVAILABLE');
          continue;
        }
        googleDiagnostics.pagesFetched += 1;
        const html = (await response.text()).slice(0, 3000000);
        let googleLaneAccepted = 0;
        const googleLaneLimit = maxCandidates;
        const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]{0,12000}?)<\/a>/gi)];
        for (const match of anchors) {
          if (!/<img\b/i.test(match[2])) continue;
          const href = decodeHtml(match[1].match(/\bhref=["']([^"']+)["']/i)?.[1] || '');
          const imgTag = match[2].match(/<img\b[^>]*>/i)?.[0] || '';
          const alt = decodeHtml(imgTag.match(/\balt=["']([^"']*)["']/i)?.[1] || '');
          const imageSrc = imgTag.match(/\b(?:data-src|src)=["']([^"']+)["']/i)?.[1] || '';
          let imageUrl = '';
          let sourceUrl = '';
          try {
            const parsedHref = new URL(href, 'https://www.google.com');
            imageUrl = parsedHref.searchParams.get('imgurl') || parsedHref.searchParams.get('mediaurl') || '';
            sourceUrl = parsedHref.searchParams.get('imgrefurl') || parsedHref.searchParams.get('url') || '';
          } catch { /* malformed Google image result */ }
          if (!imageUrl && /^https:\/\//i.test(imageSrc)) imageUrl = imageSrc;
          if (!sourceUrl && href.startsWith('https://')) sourceUrl = href;
          try {
            const image = new URL(imageUrl);
            const source = sourceUrl ? new URL(sourceUrl) : null;
            if (image.protocol !== 'https:' || isPrivateOrReservedHost(image.hostname) ||
                !source || source.protocol !== 'https:' || isPrivateOrReservedHost(source.hostname)) continue;
            let evidence = [alt, source.href].join(' ');
            if ((!matchesProgrammeTitle(evidence) || !/\b(?:studio|stage|set|decor|interior|production design|set decoration|filming|lighting|furniture)\b|دکور|صحنه|استودیو/i.test(evidence)) && inspectedImageSourcePages < 20) {
              inspectedImageSourcePages += 1;
              const page = await scrapeGenericPage(source, 6000, 0);
              if (!page.blocked) evidence += ' ' + [page.title, page.description, page.text].filter(Boolean).join(' ');
            }
            if (!matchesProgrammeTitle(evidence) ||
                !/\b(?:studio|stage|set|decor|interior|production design|set decoration|filming|lighting|furniture|behind the scenes|art department)\b|دکور|صحنه|استودیو/i.test(evidence)) continue;
            if (/\b(?:logo|favicon|avatar|icon|sprite|tracking)\b/i.test(alt + ' ' + image.pathname)) continue;
            addCandidate({
              url: image.href, candidateType: 'decor', sourceUrl: source.href,
              description: [alt, 'Google Images', queryIndex ? 'public social image search' : 'exact phrase'].filter(Boolean).join(' — ').slice(0, 1200),
              licenseStatus: 'unknown', license: 'مجوز بازنشر از منبع تصویر تأیید نشده است',
              searchSection: inferDecorImageSection(googleQuery), provider: 'google-images',
            } as DecorImageCandidate);
            googleDiagnostics.imageCardsRead += 1;
            googleLaneAccepted += 1;
            googleCandidatesAccepted += 1;
          } catch { /* malformed Google image candidate */ }
          if (googleLaneAccepted >= googleLaneLimit || candidates.length >= maxCandidates) break;
        }
      } catch (error) {
        googleDiagnostics.errors.push('GOOGLE_IMAGES_QUERY_' + queryIndex + '_ERROR:' + String(error instanceof Error ? error.message : error).slice(0, 100));
      }
    }
    googleDiagnostics.candidates = googleCandidatesAccepted;
    if (searchContext.searchDiagnosticsTarget && typeof searchContext.searchDiagnosticsTarget === 'object') {
      searchContext.searchDiagnosticsTarget.decorGoogleImageDiagnostics = googleDiagnostics;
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
            if ((searchContext.exactBingImagesOnly !== true && (!titleMatched || (!decorContext && !posterLike))) || logoLike) continue;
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
            if ((searchContext.exactBingImagesOnly !== true && (!titleMatched || (!decorContext && !posterLike))) || logoLike) continue;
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

  if (!exactBingManualMode) {
    const sectionOrder = ['overview', 'layout', 'furniture', 'lighting', 'stage', 'audience'];
    const diverseCandidates: DecorImageCandidate[] = [];
    const selectedUrls = new Set<string>();
    for (const section of sectionOrder) {
      const match = candidates.find((item) => item.searchSection === section && !selectedUrls.has(item.url));
      if (match) { diverseCandidates.push(match); selectedUrls.add(match.url); }
    }
    for (const item of candidates) if (!selectedUrls.has(item.url)) { diverseCandidates.push(item); selectedUrls.add(item.url); }
    candidates.splice(0, candidates.length, ...diverseCandidates.slice(0, maxCandidates));
  } else {
    // Exact Bing mode preserves the search engine's original ranking across
    // both pages; no section-based reordering is applied.
    candidates.splice(0, candidates.length, ...candidates.slice(0, maxCandidates));
  }
  console.info('[fetch-show-info] decor_image_candidates', { total: candidates.length, maxCandidates, fastMode, sections: [...new Set(candidates.map(item => item.searchSection))] });
  if (!candidates.length) return null;
  return { ...candidates[0], images: candidates };
}

/**
 * Collect independent, title-matched reference evidence for the smart reviewer.
 * Broad/ambiguous search hits are excluded to avoid facts from similarly named shows.
 */
function splitImportedMetadataList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : String(value || '').split(/[,،;؛|\n]+/);
  return [...new Set(values.map((item) => String(item || '').trim()).filter(Boolean))].slice(0, 20);
}

/**
 * Promote only explicit structured catalogue facts into their matching form
 * fields. Narrative guesses are deliberately left to the reviewed AI proposal
 * flow; archive category is never inferred or changed here.
 */
function applyStructuredResearchMetadata(info: Record<string, any>): void {
  const facts = info?.research?.facts || {};
  if (!info.country && (facts.wikidataCountry || facts.tvmazeCountry)) info.country = String(facts.wikidataCountry || facts.tvmazeCountry);
  if (!info.source) {
    const imdbId = String(info.imdbUrl || '').match(/\btt\d+\b/i)?.[0]?.toLowerCase() || '';
    const tvmazeId = String(facts.tvmazeImdbId || '').trim().toLowerCase();
    const tvmazeExact = !!facts.tvmazeNetwork && (!imdbId || tvmazeId === imdbId);
    const wikidataNetworks = splitImportedMetadataList(String(facts.wikidataNetwork || ''));
    const wikidataExact = !!imdbId && String(facts.wikidataImdbId || '').trim().toLowerCase() === imdbId && wikidataNetworks.length === 1;
    const primaryNetwork = tvmazeExact ? String(facts.tvmazeNetwork) : wikidataExact ? wikidataNetworks[0] : '';
    if (primaryNetwork) info.source = primaryNetwork;
  }
  if (!info.releaseYear && facts.tvmazeYearRange) info.year = String(facts.tvmazeYearRange);
  if (!info.broadcastStatus && facts.tvmazeStatus) info.broadcastStatus = String(facts.tvmazeStatus);
  if (!info.runtime && facts.tvmazeRuntime) info.runtime = String(facts.tvmazeRuntime);
  const credits = info.keyCredits && typeof info.keyCredits === 'object' ? info.keyCredits : { cast: [], hosts: [] };
  if ((!Array.isArray(credits.hosts) || credits.hosts.length === 0) && facts.tvmazeHosts) {
    credits.hosts = splitImportedMetadataList(String(facts.tvmazeHosts));
  }
  const programmeIdentity = String(info.format || facts.tvmazeType || facts.tvmazeGenres || info.imdbGenres || info.genres || '');
  const presenterLedFormat = /talk|reality|competition|game.?show|contest|تاک.?شو|رئالیتی|مسابقه|مصاحبه|گفت.?وگو/i.test(programmeIdentity);
  if (!presenterLedFormat && (!Array.isArray(credits.cast) || credits.cast.length === 0) && facts.tvmazeCast) {
    credits.cast = splitImportedMetadataList(String(facts.tvmazeCast));
  }
  info.keyCredits = credits;
  const wikipediaIntro = String(facts.wikipediaExtract || '').trim();
  const currentDescription = String(info.description || '').trim();
  // Prefer a full exact-title encyclopedia lead over a very short catalogue
  // plot, but never replace a substantive description with a shorter snippet.
  if (wikipediaIntro.length > 240 && currentDescription.length < 260 &&
      wikipediaIntro.length > currentDescription.length + 100) {
    info.description = wikipediaIntro.slice(0, 5000);
  }
  const descriptionKey = normalizeTitle(String(info.description || ''));
  const summaryCandidates = [facts.tvmazeSummary, facts.wikipediaExtract]
    .map((value: unknown) => String(value || '').trim())
    .filter((value: string) => value.length > 120 && normalizeTitle(value) !== descriptionKey);
  if (!info.summary && summaryCandidates.length) info.summary = summaryCandidates[0].slice(0, 5000);
  if (!Array.isArray(info.topicTags) || info.topicTags.length === 0) {
    const genres = info.imdbGenres || info.genres || facts.tvmazeGenres || facts.wikidataGenres;
    const tags = splitImportedMetadataList(genres);
    if (tags.length) info.topicTags = tags;
  }
}

function applyProgramStructure(info: Record<string, any>): void {
  const evidence = info?.research?.facts || {};
  const structure = inferProgramStructure({
    imdbContentType: info.imdbContentType || evidence.imdbContentType,
    imdbGenres: [info.imdbGenres, info.genres, evidence.tvmazeGenres, evidence.wikidataGenres].filter(Boolean).join(', '),
    imdbDescription: [info.description, info.summary, evidence.wikipediaExtract].filter(Boolean).join(' '),
    tvmazeType: evidence.tvmazeType,
    tvmazeGenres: evidence.tvmazeGenres,
    wikipediaType: evidence.wikipediaType,
    wikipediaFormat: [evidence.wikipediaFormat, evidence.wikipediaFormatSection].filter(Boolean).join(' '),
    wikidataDescription: evidence.wikidataDescription,
  });
  // This is the broad programme form, never the archive's user-defined category.
  if (structure) {
    info.format = structure.label;
    info.isFilm = structure.isFilm;
  } else if (!String(info.format || '').trim()) {
    const explicitFormat = String(evidence.wikipediaFormat || evidence.tvmazeType || '').trim();
    if (explicitFormat) info.format = explicitFormat;
  }
}

function sampleEpisodesAcrossSeasons(episodes: any[], maxSamples = 24): Array<Record<string, string | number>> {
  const bySeason = new Map<number, any[]>();
  for (const episode of Array.isArray(episodes) ? episodes : []) {
    const season = Number(episode?.season);
    const number = Number(episode?.number);
    if (!Number.isInteger(season) || season < 1 || !Number.isInteger(number) || number < 1) continue;
    const group = bySeason.get(season) || [];
    group.push(episode);
    bySeason.set(season, group);
  }
  const allSeasons = [...bySeason.keys()].sort((a, b) => a - b);
  const seasons = allSeasons.length > maxSamples && maxSamples > 1
    ? Array.from({ length: maxSamples }, (_, index) =>
        allSeasons[Math.round(index * (allSeasons.length - 1) / (maxSamples - 1))])
    : allSeasons;
  for (const group of bySeason.values()) group.sort((a, b) => Number(a.number) - Number(b.number));
  const selected: any[] = [];
  // Round-robin across seasons; within each season choose opening, middle and
  // closing episodes first, then fill remaining slots without over-weighting one season.
  const indexes = [0, 0.5, 1];
  for (const fraction of indexes) {
    for (const season of seasons) {
      if (selected.length >= maxSamples) break;
      const group = bySeason.get(season)!;
      const index = Math.round(fraction * (group.length - 1));
      const episode = group[index];
      if (episode && !selected.some(item => item.id === episode.id)) selected.push(episode);
    }
    if (selected.length >= maxSamples) break;
  }
  if (selected.length < maxSamples) {
    for (let depth = 1; selected.length < maxSamples; depth++) {
      let added = false;
      for (const season of seasons) {
        const group = bySeason.get(season)!;
        const episode = group[depth];
        if (episode && !selected.some(item => item.id === episode.id)) {
          selected.push(episode);
          added = true;
          if (selected.length >= maxSamples) break;
        }
      }
      if (!added) break;
    }
  }
  return selected
    .sort((a, b) => Number(a.season) - Number(b.season) || Number(a.number) - Number(b.number))
    .map(episode => ({
      season: Number(episode.season),
      episode: Number(episode.number),
      title: String(episode.name || '').trim().slice(0, 180),
      airdate: String(episode.airdate || episode.airstamp || '').slice(0, 32),
      summary: String(episode.summary || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 650),
    }));
}

async function fetchProgramResearch(title: string, expectedImdbId = '', db?: any): Promise<{ sources: any[]; facts: Record<string, string> }> {
  const query = cleanQuery(title);
  const sources: any[] = [];
  const facts: Record<string, string> = {};
  if (!query) return { sources, facts };
  const normalizeKey = (value: string) => normalizeTitle(value).replace(/\s+/g, '');
  const queryKey = normalizeKey(query);
  let officialSiteUrl = '';
  let officialSiteDomain = '';
  const knownOfficialDomains = ['bbc.co.uk', 'itv.com', 'channel4.com', 'channel5.com', 'sky.com', 'abc.com', 'cbs.com', 'nbc.com', 'fox.com', 'netflix.com', 'primevideo.com', 'amazon.com', 'disneyplus.com', 'hulu.com'];
  const isOfficialDomain = (domain: string) => !!domain && (
    (!!officialSiteDomain && (domain === officialSiteDomain || domain.endsWith('.' + officialSiteDomain))) ||
    knownOfficialDomains.some(known => domain === known || domain.endsWith('.' + known))
  );
  const researchStopWords = new Set(['the', 'and', 'for', 'with', 'from', 'on', 'in', 'of', 'a', 'an', 'to', 'at', 'by', 'show', 'series', 'programme', 'program', 'tv', 'television', 'uk', 'us', 'season', 'special']);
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
    if (!source?.url) return;
    const existingIndex = sources.findIndex(item => item.url === source.url);
    if (existingIndex >= 0) {
      const existing = sources[existingIndex];
      const strength = (item: any) => {
        const typeStrength = item?.type === 'international_page_metadata' || item?.type === 'wikipedia' || item?.type === 'tv_catalogue' ? 3
          : /decor_image_candidate|wikimedia_commons_decor/.test(String(item?.type || '')) ? 2
            : item?.type === 'international_web_search' ? 1 : 2;
        const topicStrength = item?.topic === 'decor' ? 3 : item?.topic === 'format' ? 2 : 0;
        return typeStrength * 10 + topicStrength;
      };
      const preferred = strength(source) > strength(existing) ? source : existing;
      const secondary = preferred === source ? existing : source;
      sources[existingIndex] = {
        ...secondary,
        ...preferred,
        topic: preferred.topic || secondary.topic || 'general',
        text: [preferred.text, secondary.text].filter(Boolean).join('\n\n').slice(0, 6000),
      };
      return;
    }
    sources.push(source);
  };

  // Use public, title-matched catalogues and Bing RSS research; no external paid AI search dependency.\n\n  // Public, no-key international TV catalogue. It is a useful structured
  // cross-check, but only exact title matches are accepted as programme facts.
  try {
    const response = await fetchRetry(
      'https://api.tvmaze.com/search/shows?q=' + encodeURIComponent(query),
      { headers: { 'User-Agent': UA, 'Accept': 'application/json' }, signal: AbortSignal.timeout(8000) }, 1,
    );
    if (response) {
      const results = await response.json();
      const exactMatches = (Array.isArray(results) ? results : []).filter((entry: any) =>
        normalizeKey(String(entry?.show?.name || '')) === queryKey);
      const expectedId = String(expectedImdbId || '').trim().toLowerCase();
      // A title-only match is not enough for ambiguous programme names.
      // When the user supplied an IMDb title ID, require TVmaze's external IMDb
      // ID to match it exactly; otherwise accept only a unique exact-title result.
      const exact = expectedId
        ? exactMatches.find((entry: any) => String(entry?.show?.externals?.imdb || '').trim().toLowerCase() === expectedId)
        : exactMatches.length === 1 ? exactMatches[0] : null;
      const show = exact?.show;
      if (show?.url) {
        const summary = String(show.summary || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        if (summary.length > 120) facts.tvmazeSummary = summary.slice(0, 5000);
        const network = show.network?.name || show.webChannel?.name || '';
        const matchedTvmazeImdb = String(show.externals?.imdb || '').trim().toLowerCase();
        if (matchedTvmazeImdb) facts.tvmazeImdbId = matchedTvmazeImdb;
        if (network) facts.tvmazeNetwork = String(network);
        const tvmazeCountry = show.network?.country?.name || show.webChannel?.country?.name || '';
        if (tvmazeCountry) facts.tvmazeCountry = String(tvmazeCountry);
        if (typeof show.officialSite === 'string' && show.officialSite.trim()) {
          try {
            const officialUrl = new URL(show.officialSite);
            if (officialUrl.protocol === 'https:' && !isPrivateOrReservedHost(officialUrl.hostname)) {
              officialSiteUrl = officialUrl.href;
              officialSiteDomain = officialUrl.hostname.replace(/^www\./i, '').toLowerCase();
              facts.officialSiteUrl = officialSiteUrl;
            }
          } catch { /* ignore malformed catalogue official-site URLs */ }
        }
        const factsList = [
          show.type ? 'Type: ' + show.type : '',
          Array.isArray(show.genres) && show.genres.length ? 'Genres: ' + show.genres.join(', ') : '',
          show.premiered ? 'Premiered: ' + show.premiered : '',
          show.ended ? 'Ended: ' + show.ended : '',
          show.status ? 'Status: ' + show.status : '',
          show.averageRuntime || show.runtime ? 'Runtime: ' + (show.averageRuntime || show.runtime) + ' minutes' : '',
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
        facts.tvmazeMatchBasis = expectedId ? 'IMDb ID exact match' : 'Unique exact title';
        if (show.type) facts.tvmazeType = String(show.type);
        if (Array.isArray(show.genres) && show.genres.length) facts.tvmazeGenres = show.genres.join(', ');
        const premieredYear = String(show.premiered || '').match(/\b(19|20)\d{2}\b/)?.[0] || '';
        const endedYear = String(show.ended || '').match(/\b(19|20)\d{2}\b/)?.[0] || '';
        if (premieredYear) facts.tvmazeYearRange = endedYear && endedYear !== premieredYear
          ? premieredYear + '–' + endedYear
          : (!show.ended && /running|in development/i.test(String(show.status || ''))
            ? premieredYear + '–اکنون' : premieredYear);
        if (show.status) facts.tvmazeStatus = String(show.status);
        if (show.averageRuntime || show.runtime) facts.tvmazeRuntime = String(show.averageRuntime || show.runtime) + ' دقیقه';

        // Credits are fetched only after the TVmaze record has matched the
        // supplied IMDb identifier (or a unique exact title when no ID exists).
        // Keep host/presenter roles separate from ordinary cast members.
        try {
          const [castResponse, crewResponse] = await Promise.all([
            fetchRetry('https://api.tvmaze.com/shows/' + encodeURIComponent(String(show.id)) + '/cast', {
              headers: { 'User-Agent': UA, 'Accept': 'application/json' }, signal: AbortSignal.timeout(8000),
            }, 1),
            fetchRetry('https://api.tvmaze.com/shows/' + encodeURIComponent(String(show.id)) + '/crew', {
              headers: { 'User-Agent': UA, 'Accept': 'application/json' }, signal: AbortSignal.timeout(8000),
            }, 1),
          ]);
          const castPayload = castResponse?.ok ? await castResponse.json() : [];
          const crewPayload = crewResponse?.ok ? await crewResponse.json() : [];
          const castNames = [...new Set((Array.isArray(castPayload) ? castPayload : [])
            .map((item: any) => String(item?.person?.name || '').trim()).filter(Boolean))].slice(0, 40);
          const crewItems = Array.isArray(crewPayload) ? crewPayload : [];
          const hostNames = [...new Set(crewItems
            .filter((item: any) => /host|presenter/i.test(String(item?.type || '')))
            .map((item: any) => String(item?.person?.name || '').trim()).filter(Boolean))].slice(0, 20);
          if (castNames.length) facts.tvmazeCast = castNames.join(', ');
          if (hostNames.length) facts.tvmazeHosts = hostNames.join(', ');
          if (castNames.length || hostNames.length) {
            const creditLines = [
              hostNames.length ? 'Host: ' + hostNames.join(', ') : '',
              castNames.length ? 'Cast: ' + castNames.join(', ') : '',
            ].filter(Boolean);
            pushSource({
              type: 'tv_catalogue', language: 'en', title: String(show.name || query) + ' — credits',
              url: String(show.url), domain: 'tvmaze.com',
              text: ['Exact IMDb ID match: ' + (expectedId || 'unique exact title'), ...creditLines].join('\n').slice(0, 3500),
              evidenceNote: 'Host/Presenter and cast roles from the exact-matched TVmaze programme record; presenter roles are kept separate and prioritized for talk, reality and competition formats.',
            });
          }
        } catch { /* credit catalogue is optional; retain other structured facts */ }

        // Episode-level structure is accepted only when the TVmaze record carries
        // the exact IMDb ID supplied by the user. Title-only matches never reach here.
        const matchedExternalImdb = String(show?.externals?.imdb || '').trim().toLowerCase();
        if (/^tt\d+$/i.test(expectedId) && matchedExternalImdb === expectedId) {
          const episodesUrl = 'https://api.tvmaze.com/shows/' + encodeURIComponent(String(show.id)) + '/episodes?specials=1';
          try {
            const episodesResponse = await fetchRetry(episodesUrl, {
              headers: { 'User-Agent': UA, 'Accept': 'application/json' },
              signal: AbortSignal.timeout(8000),
            }, 1);
            if (episodesResponse?.ok) {
              const episodesPayload = await episodesResponse.json();
              const allEpisodes = Array.isArray(episodesPayload) ? episodesPayload : [];
              const episodeSample = sampleEpisodesAcrossSeasons(allEpisodes, 24);
              if (episodeSample.length) {
                const seasonCount = new Set(episodeSample.map(item => item.season)).size;
                const episodeText = episodeSample.map(item =>
                  'S' + item.season + 'E' + item.episode + ' — ' + item.title +
                  (item.airdate ? ' (' + item.airdate + ')' : '') +
                  (item.summary ? '\n' + item.summary : '')
                ).join('\n\n');
                facts.tvmazeEpisodesUrl = episodesUrl;
                facts.tvmazeEpisodeCount = String(allEpisodes.length);
                facts.tvmazeEpisodeSampleCount = String(episodeSample.length);
                facts.tvmazeEpisodeSeasonCount = String(seasonCount);
                facts.tvmazeEpisodeSample = JSON.stringify(episodeSample);
                pushSource({
                  type: 'tvmaze_episode_sample',
                  language: 'en',
                  title: String(show.name || query) + ' — selected episodes across seasons',
                  url: episodesUrl,
                  domain: 'api.tvmaze.com',
                  text: [
                    'Exact IMDb ID match: ' + expectedId,
                    'TVmaze show ID: ' + String(show.id),
                    'Episodes in catalogue: ' + String(allEpisodes.length),
                    'Episodes in sample: ' + String(episodeSample.length),
                    'Seasons represented in sample: ' + String(seasonCount),
                    'Deterministic sample limit: 24 episodes, distributed across seasons.',
                    episodeText,
                  ].join('\n\n').slice(0, 18000),
                  evidenceNote: 'Episode-level source material from the exact IMDb-matched TVmaze record. Episode descriptions are clues for later analysis; they do not independently confirm recurring segments, episode timing, or a fixed programme rundown.',
                });
              }
            }
          } catch { /* episode catalogue is optional; retain show-level evidence */ }
        }
      }
    }
  } catch { /* continue with independent sources */ }

  if (officialSiteUrl) {
    try {
      const officialUrl = new URL(officialSiteUrl);
      const page = await scrapeGenericPage(officialUrl);
      const pageTitle = String(page.title || '').trim();
      const pageDescription = String(page.description || '').trim();
      const pageText = pageTitle + ' ' + pageDescription + ' ' + String(page.text || '');
      if (!page.blocked && pageText.length > 120 && hasTitleMatch(pageText)) {
        pushSource({
          type: 'official_programme_page', topic: 'official', language: /[\u0600-\u06FF]/.test(pageText) ? 'fa' : 'en',
          title: pageTitle.slice(0, 300) || query, url: officialUrl.href,
          domain: officialUrl.hostname.replace(/^www\./i, '').toLowerCase(), sourceClass: 'official',
          text: [pageDescription, page.text].filter(Boolean).join('\n\n').slice(0, 6000),
          evidenceNote: 'Official programme website supplied by the exact-title TV catalogue; use it for presenter and broadcast-status facts only when explicitly stated.',
        });
      }
    } catch { /* official programme page is optional */ }
  }

  // Resolve the exact Wikidata item by the supplied IMDb ID before using
  // any title-only entity search. This prevents same-name programmes from
  // leaking their country, network or format into the requested record.
  let wikidataWikipediaTitleEn = '';
  let wikidataWikipediaTitleFa = '';
  if (/^tt\d+$/i.test(String(expectedImdbId || ''))) {
    try {
      const imdbId = String(expectedImdbId).trim();
      const sparql = [
        'PREFIX schema: <http://schema.org/> SELECT ?item ?itemLabel ?itemDescription ?countryLabel ?networkLabel ?genreLabel ?enArticleTitle ?faArticleTitle WHERE {',
        '?item wdt:P345 "' + imdbId + '".',
        'OPTIONAL { ?item wdt:P17 ?country. }',
        'OPTIONAL { ?item wdt:P449 ?network. }',
        'OPTIONAL { ?item wdt:P136 ?genre. }',
        'OPTIONAL { ?enArticle schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>; schema:name ?enArticleTitle. }',
        'OPTIONAL { ?faArticle schema:about ?item; schema:isPartOf <https://fa.wikipedia.org/>; schema:name ?faArticleTitle. }',
        'SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }',
        '} LIMIT 12',
      ].join(' ');
      const endpoint = 'https://query.wikidata.org/sparql?query=' + encodeURIComponent(sparql);
      const response = await fetchRetry(endpoint, {
        headers: { 'User-Agent': UA, 'Accept': 'application/sparql-results+json' },
        signal: AbortSignal.timeout(8000),
      }, 1);
      if (response) {
        const payload = await response.json();
        const bindings = Array.isArray(payload?.results?.bindings) ? payload.results.bindings : [];
        const first = bindings[0];
        const value = (key: string) => String(first?.[key]?.value || '').trim();
        const uniqueValues = (key: string) => [...new Set(bindings.map((item: any) => String(item?.[key]?.value || '').trim()).filter(Boolean))];
        const itemUri = value('item');
        const title = value('itemLabel');
        const description = value('itemDescription');
        const countries = uniqueValues('countryLabel');
        const networks = uniqueValues('networkLabel');
        const genres = uniqueValues('genreLabel');
        wikidataWikipediaTitleEn = value('enArticleTitle');
        wikidataWikipediaTitleFa = value('faArticleTitle');
        if (itemUri && title) {
          const countryText = countries.length ? 'Country of origin: ' + countries.join(', ') : '';
          const networkText = networks.length ? 'Network/platform: ' + networks.join(', ') : '';
          const genreText = genres.length ? 'Genres: ' + genres.join(', ') : '';
          const sourceText = [
            'Title: ' + title,
            description ? 'Description: ' + description : '',
            countryText,
            networkText,
            genreText,
            'IMDb ID: ' + imdbId,
          ].filter(Boolean).join('\n');
          const itemId = itemUri.split('/').pop() || '';
          const entityUrl = 'https://www.wikidata.org/wiki/' + itemId;
          pushSource({
            type: 'wikidata',
            language: 'en',
            title,
            url: entityUrl,
            domain: 'wikidata.org',
            text: sourceText.slice(0, 3500),
            evidenceNote: 'Wikidata entity resolved by exact IMDb identifier ' + imdbId + '; title-only matches are not used for this record.',
          });
          facts.wikidataUrl = entityUrl;
          facts.wikidataImdbId = imdbId;
          facts.wikidataTitle = title;
          if (description) facts.wikidataDescription = description;
          if (countries.length) facts.wikidataCountry = countries.join(', ');
          if (networks.length) facts.wikidataNetwork = networks.join(', ');
          if (genres.length) facts.wikidataGenres = genres.join(', ');
          if (wikidataWikipediaTitleEn) facts.wikidataWikipediaTitleEn = wikidataWikipediaTitleEn;
          if (wikidataWikipediaTitleFa) facts.wikidataWikipediaTitleFa = wikidataWikipediaTitleFa;
        }
      }
    } catch { /* exact-ID Wikidata lookup is optional; never fall back to a different title */ }
  }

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
      const exactTitleCandidate = candidates.find((item: any) => normalizeKey(String(item?.title || '')) === queryKey);
      const linkedTitle = lang === 'en' ? wikidataWikipediaTitleEn : wikidataWikipediaTitleFa;
      const pageTitle = linkedTitle || (expectedImdbId ? '' : String(exactTitleCandidate?.title || ''));
      if (!pageTitle) continue;
      const summaryResponse = await fetchRetry(
        `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`,
        { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, 1,
      );
      if (!summaryResponse) continue;
      const summary = await summaryResponse.json();
      const extract = String(summary?.extract || '').trim();
      const url = String(summary?.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(pageTitle.replace(/ /g, '_'))}`);
      const programmeFormat = await fetchWikipediaFormat(lang, pageTitle);
      const programmeType = await fetchWikipediaInfoboxProgramType(lang, pageTitle);
      if (programmeType) facts.wikipediaType = programmeType;
      const programmeFormatSection = await fetchWikipediaSectionText(lang, pageTitle, [
        'Format', 'Programme format', 'Program format', 'Format and structure', 'Format and production', 'Format and content',
      ]);
      if (programmeFormat) facts.wikipediaFormat = programmeFormat;
      if (programmeFormatSection) facts.wikipediaFormatSection = programmeFormatSection.slice(0, 3500);
      if (extract || programmeFormatSection || programmeFormat) {
        pushSource({
          type: 'wikipedia',
          topic: programmeFormatSection || programmeFormat ? 'format' : 'general',
          language: lang,
          title: String(summary?.title || pageTitle),
          url,
          domain: lang + '.wikipedia.org',
          text: [programmeFormatSection, programmeFormat, extract].filter(Boolean).join('\n\n').slice(0, 5000),
          evidenceNote: 'Wikipedia article lead and programme-format material, where available.',
        });
        facts.wikipediaTitle = String(summary?.title || pageTitle);
        facts.wikipediaUrl = url;
        if (extract) facts.wikipediaExtract = extract.slice(0, 2200);
      }
      if (programmeFormatSection || programmeFormat) break;
    } catch { /* encyclopedia unavailable: continue with other sources */ }
  }

  for (const language of expectedImdbId ? [] : ['en', 'fa']) {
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
    `"${query}" television programme TV show series overview`,
    `"${query}" site:imdb.com/title OR site:thetvdb.com OR site:tvmaze.com OR site:themoviedb.org`,
    `"${query}" cast actors presenters hosts directors producers`,
    `"${query}" premiere year first aired final season episodes`,
    `"${query}" episode runtime duration broadcast status ongoing cancelled ended`,
    `"${query}" synopsis themes subject matter genre topics`,
    `"${query}" official broadcaster channel network streaming platform`,
    `"${query}" episode format recurring segments programme structure`,
    `"${query}" production company distributor country of origin network`,
    `"${query}" interview creator host presenter director production background`,
    `"${query}" television studio set design stage decor audience`,
    `"${query}" studio interior set materials colors audience seating capacity`,
    `"${query}" filming locations office workplace homes houses properties interiors`,
    `"${query}" production design interior architecture office real estate filming locations`,
    `"${query}" behind the scenes studio set design construction materials and stage layout`,
    `"${query}" site:rts.org.uk OR site:architecturaldigest.com production design set design`,
    `"${query}" site:aputure.com lighting designer studio set`,
    `"${query}" site:bbc.co.uk OR site:bbc.com filming location castle interior set design`,
    `"${query}" site:housebeautiful.com decor set interior filming location`,
    `"${query}" site:goodhomesmagazine.com decor set interior`,
    `"${query}" site:graziadaily.co.uk set decor interior design`,
    ...(/\btraitors?\b/i.test(query) ? [
      '"The Traitors" Ardross Castle interiors set design',
      '"The Traitors" round table room library hall set',
    ] : []),
  ];
  const paidResearchPromise = db
    ? searchResearchSources(db, '"' + query + '" television programme official broadcaster format country host synopsis')
        .catch((error) => {
          console.warn('[fetch-show-info] Tavily programme research unavailable; continuing with public search', error instanceof Error ? error.name : 'unknown');
          return null;
        })
    : Promise.resolve(null);
  const webResults = await Promise.all(webQueries.map(async (searchQuery, queryIndex) => {
    const researchTopic = queryIndex === 6 ? 'official' : queryIndex === 7 ? 'format' : queryIndex >= 10 ? 'decor' : 'general';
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
          const officialResult = queryIndex === 6 && isOfficialDomain(domain);
          if (queryIndex === 6 && !officialResult) return null;
          // Iranian domains are excluded unconditionally, including broadcaster/official-domain matches.
          if (domain === 'ir' || domain.endsWith('.ir') || excludedDomainsForResearch(domain)) return null;
          const normalizedEvidence = normalizeTitle(resultTitle + ' ' + snippet);
          if (!hasTitleMatch(normalizedEvidence)) return null;
          return {
            type: officialResult ? 'official_broadcaster_search' : 'international_web_search',
            topic: researchTopic,
            language: /[\u0600-\u06FF]/.test(resultTitle + ' ' + snippet) ? 'fa' : 'en',
            title: resultTitle.slice(0, 300), url: parsed.href, domain,
            sourceClass: officialResult ? 'official' : 'international_reference',
            text: snippet,
            evidenceNote: 'Search-result excerpt only; not the full page. Treat as a lead until the linked page is checked.',
          };
        } catch { return null; }
      }).filter(Boolean);
    } catch { return []; }
  }));
  const searchLeads = webResults.flat().filter(Boolean) as any[];
  const paidResearchProvider = await paidResearchPromise;
  if (paidResearchProvider) {
    facts.researchProvider = paidResearchProvider.provider;
    facts.researchCacheHit = String(paidResearchProvider.cached);
    facts.researchFallbackUsed = String(paidResearchProvider.fallbackUsed);
    facts.researchQuotaBlocked = paidResearchProvider.quotaBlocked.join(',');
    facts.researchProviderConfigured = paidResearchProvider.configuredProviders.join(',');
    facts.researchProviderErrors = paidResearchProvider.providerErrors.join(',');
    const tavilyLeads = paidResearchProvider.items.flatMap((item) => {
      try {
        const parsed = new URL(item.url);
        const domain = parsed.hostname.replace(/^www\./i, '').toLowerCase();
        if (parsed.protocol !== 'https:' || isPrivateOrReservedHost(parsed.hostname) ||
            domain === 'ir' || domain.endsWith('.ir') || excludedDomainsForResearch(domain) ||
            !hasTitleMatch(item.title + ' ' + item.snippet)) return [];
        return [{
          type: 'international_web_search',
          topic: 'general',
          language: /[\u0600-\u06FF]/.test(item.title + ' ' + item.snippet) ? 'fa' : 'en',
          title: item.title.slice(0, 300),
          url: parsed.href,
          domain,
          sourceClass: 'international_reference',
          text: item.snippet.slice(0, 1800),
          evidenceNote: 'Tavily search-result excerpt only; not the full page. Treat as a lead until the linked page is checked.',
        }];
      } catch { return []; }
    });
    searchLeads.unshift(...tavilyLeads);
  } else {
    facts.researchProvider = 'none';
    facts.researchProviderConfigured = '';
    facts.researchProviderErrors = db ? 'TAVILY_ORCHESTRATOR_FAILED' : '';
  }
  // Prioritize programme-environment research so general synopsis hits cannot
  // crowd out the documentary sources needed by the decor-analysis pathway.
  const orderedSearchLeads = [
    ...searchLeads.filter((item: any) => item.topic === 'decor').slice(0, 12),
    ...searchLeads.filter((item: any) => item.topic === 'format').slice(0, 4),
    ...searchLeads.filter((item: any) => item.topic === 'general').slice(0, 4),
  ];
  for (const result of orderedSearchLeads) {
    pushSource(result);
    if (sources.filter(source => source.type === 'international_web_search').length >= 16) break;
  }

  // Inspect a small number of matching public pages, rather than treating a
  // search snippet as verified evidence. Only page metadata that independently
  // repeats the programme title and contains relevant programme context is kept.
  const isCelebrityTraitorsResearch = /\bcelebrity\b/i.test(query) && /\btraitors?\b/i.test(query);
  const curatedDecorPages = isCelebrityTraitorsResearch ? [
    { type: 'decor_inspiration_reference', sourceClass: 'inspiration', topic: 'decor', title: 'Could your home pull off The Traitors look? — House Beautiful', url: 'https://www.housebeautiful.com/uk/decorate/looks/a74089504/the-traitors-home-decor-castle-inspired-details/', curated: true, evidenceNote: 'Lifestyle design guidance about visual inspiration for Ardross Castle; use only as clearly labelled inspiration, not verified production specifications.' },
    { type: 'decor_production_design_reference', sourceClass: 'production_design', topic: 'decor', title: 'The Traitors Castle — Architectural Digest', url: 'https://www.architecturaldigest.com/story/the-traitors-ardross-castle', curated: true, evidenceNote: 'Franchise-level reporting with production designer Mathieu Weekes; use only details directly attributed to the production designer and note that it describes The Traitors franchise rather than proving every detail is unchanged in each Celebrity season.' },
    { type: 'decor_location_reference', sourceClass: 'location_context', topic: 'decor', title: 'Where is The Celebrity Traitors filmed? — House & Garden', url: 'https://www.houseandgarden.co.uk/article/the-celebrity-traitors-ardross-castle-filming-location', curated: true, evidenceNote: 'Location and room-context reference; it does not by itself establish technical set specifications.' },
    { type: 'decor_location_reference', sourceClass: 'location_context', topic: 'decor', title: 'Ardross Castle filming location — Tatler', url: 'https://www.tatler.com/article/ardross-castle-traitors-filming-location-bbc', curated: true, evidenceNote: 'Editorial location description of Ardross Castle and visible rooms; do not infer unseen set details.' },
  ] : [];
  const pageCandidates = [...new Map([
    ...curatedDecorPages,
    ...orderedSearchLeads.filter((item: any) => item.topic === 'decor').slice(0, 8),
    ...orderedSearchLeads.filter((item: any) => item.topic === 'format').slice(0, 3),
    ...orderedSearchLeads.filter((item: any) => item.topic === 'official').slice(0, 4),
    ...orderedSearchLeads.filter((item: any) => item.topic === 'general').slice(0, 3),
  ].map((item: any) => [item.url, item])).values()].slice(0, 16);
  const inspectedPages = await Promise.all(pageCandidates.map(async (candidate: any) => {
    try {
      const pageUrl = new URL(String(candidate.url || ''));
      if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname)) return null;
      const page = await scrapeGenericPage(pageUrl);
      const pageTitle = String(page.title || candidate.title || '').trim();
      const pageDescription = String(page.description || '').trim();
      const pageText = pageTitle + ' ' + pageDescription + ' ' + String(page.text || '');
      const curatedFranchiseContext = candidate.curated === true && isCelebrityTraitorsResearch && /ardross/i.test(pageText) && /traitors?/i.test(pageText);
      if (page.blocked || pageText.length < 180 || (!hasTitleMatch(pageText) && !curatedFranchiseContext)) return null;
      const pageDomain = pageUrl.hostname.replace(/^www\./i, '').toLowerCase();
      const officialPage = candidate.topic === 'official' && isOfficialDomain(pageDomain);
      return {
        type: officialPage ? (officialSiteDomain && (pageDomain === officialSiteDomain || pageDomain.endsWith('.' + officialSiteDomain)) ? 'official_programme_page' : 'official_broadcaster_page') : (candidate.type || 'international_page_metadata'),
        topic: candidate.topic || 'general',
        language: /[\u0600-\u06FF]/.test(pageText) ? 'fa' : 'en',
        title: pageTitle.slice(0, 300),
        url: pageUrl.href,
        domain: pageDomain,
        sourceClass: officialPage ? 'official' : (candidate.sourceClass || 'international_reference'),
        text: [pageDescription, page.text].filter(Boolean).join('\n\n').slice(0, 6000),
        evidenceNote: candidate.evidenceNote || 'The linked public page title, metadata and visible page copy were read; use only the parts that directly support the field being assessed.',
      };
    } catch { return null; }
  }));
  for (const page of inspectedPages) if (page) pushSource(page);

  // Fill programme identity/content fields first. Decor research is a separate
  // workflow and must not crowd cast, year, runtime, network, synopsis or format
  // evidence out of the bounded assistant payload.
  const orderedSources = [
    ...sources.filter(source => source.topic !== 'decor' && source.type !== 'international_web_search' && source.type !== 'official_broadcaster_search'),
    ...sources.filter(source => source.topic === 'official' && source.type !== 'official_broadcaster_search'),
    ...sources.filter(source => source.topic === 'format' && source.type !== 'international_web_search'),
    ...sources.filter(source => source.topic === 'general' && source.type !== 'international_web_search'),
    ...sources.filter(source => source.type === 'international_web_search' && source.topic === 'general'),
    ...sources.filter(source => source.type === 'official_broadcaster_search'),
    ...sources.filter(source => source.topic === 'format' && source.type === 'international_web_search'),
    ...sources.filter(source => source.topic === 'decor' && source.type !== 'international_web_search'),
    ...sources.filter(source => source.topic === 'decor' && source.type === 'international_web_search'),
  ];
  const prioritizedSources: any[] = [];
  const prioritizedUrls = new Set<string>();
  for (const source of orderedSources) {
    if (!source?.url || prioritizedUrls.has(source.url)) continue;
    prioritizedUrls.add(source.url);
    prioritizedSources.push(source);
  }
  facts.webSearchCount = String(sources.filter(source => ['international_web_search', 'ai_web_search'].includes(source.type)).length);
  facts.webSearchProvider = (paidResearchProvider?.provider && paidResearchProvider.provider !== 'none' ? 'Tavily + ' : '') + 'Bing RSS + TVmaze + Wikipedia + Wikidata';
  facts.researchScope = 'international_external_sources_only';
  return { sources: prioritizedSources.slice(0, 18), facts };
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
async function scrapeGenericPage(pageUrl: URL, timeoutMs = 12000, retries = 1): Promise<{ title?: string; description?: string; image?: string; imageAlt?: string; images?: Array<{ url: string; alt: string }>; text?: string; extractionStatus?: string; blocked?: boolean }> {
  const out: { title?: string; description?: string; image?: string; imageAlt?: string; images?: Array<{ url: string; alt: string }>; text?: string; extractionStatus?: string; blocked?: boolean } = {};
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
  // Extract editorial images embedded in the same publisher page. These are
  // suggestions only; attribution is retained and no image is auto-imported.
  const pageImages = new Map<string, { url: string; alt: string }>();
  const addPageImage = (rawValue: unknown, altValue: unknown = '', sizeHint = '') => {
    const raw = decode(rawValue).replace(/\u0026/g, '&').trim().split(/\s+/)[0];
    if (!raw || /^data:/i.test(raw)) return;
    try {
      const imageUrl = new URL(raw, pageUrl);
      if (imageUrl.protocol !== 'https:' || imageUrl.username || imageUrl.password || isPrivateOrReservedHost(imageUrl.hostname) || /\.(?:svg|ico)(?:$|[?#])/i.test(imageUrl.href)) return;
      const alt = decode(altValue).slice(0, 500);
      const evidence = (alt + ' ' + imageUrl.pathname + ' ' + sizeHint).toLowerCase();
      if (/\b(?:logo|icon|avatar|sprite|pixel|tracking|favicon|badge|spinner|placeholder)\b/.test(evidence)) return;
      const dimensions = sizeHint.match(/\d+/g)?.map(Number) || [];
      if (dimensions.some(value => value > 0 && value < 150)) return;
      const key = imageUrl.href.split('#')[0];
      if (!pageImages.has(key) && pageImages.size < 12) pageImages.set(key, { url: key, alt });
    } catch { /* ignore malformed page image URLs */ }
  };
  if (rawImage) addPageImage(rawImage, rawImageAlt, 'Open Graph image');
  const getAttribute = (tag: string, name: string) => {
    const attributes = [...tag.matchAll(/([a-zA-Z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)];
    const match = attributes.find(attribute => attribute[1].toLowerCase() === name.toLowerCase());
    return match?.[2] || match?.[3] || '';
  };
  for (const match of html.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
    const tag = match[0];
    const alt = getAttribute(tag, 'alt');
    const sizeHint = [getAttribute(tag, 'width'), getAttribute(tag, 'height')].join(' ');
    const rawSrc = getAttribute(tag, 'data-src') || getAttribute(tag, 'data-original') || getAttribute(tag, 'data-lazy-src') || getAttribute(tag, 'src');
    const rawSrcSet = getAttribute(tag, 'srcset') || getAttribute(tag, 'data-srcset');
    const srcSetUrl = rawSrcSet.split(',').map(value => value.trim().split(/\s+/)[0]).filter(Boolean).at(-1) || '';
    addPageImage(rawSrc || srcSetUrl, alt, sizeHint);
    if (pageImages.size >= 12) break;
  }
  out.images = [...pageImages.values()];
  // Extract the publisher's article body, not the site's navigation and chrome.
  const cleanArticleMarkup = (markup: string): string => decode(markup
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|form|nav|header|footer|aside)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:div|section)[^>]*(?:id|class)=["'][^"']*(?:cookie|consent|advert|promo|social|share|related|recommend|sidebar|breadcrumb|navigation|menu|footer|header)[^"']*["'][^>]*>[\s\S]*?<\/(?:div|section)>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/section|\/article|\/blockquote|\/tr)[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[\t\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ ]{2,}/g, ' ')
  ).split('\n').map(line => line.trim()).filter(Boolean).join('\n').trim();
  const articleCandidates: Array<{ text: string; source: string }> = [];
  const jsonLdBody = (value: any): string[] => {
    if (!value || typeof value !== 'object') return [];
    const found: string[] = [];
    if (typeof value.articleBody === 'string' && value.articleBody.trim()) found.push(value.articleBody.trim());
    if (Array.isArray(value)) for (const item of value) found.push(...jsonLdBody(item));
    if (Array.isArray(value['@graph'])) for (const item of value['@graph']) found.push(...jsonLdBody(item));
    if (value.mainEntity && typeof value.mainEntity === 'object') found.push(...jsonLdBody(value.mainEntity));
    return found;
  };
  for (const match of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(match[1].replace(/^\uFEFF/, '').trim());
      for (const body of jsonLdBody(parsed)) articleCandidates.push({ text: body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), source: 'jsonld_articleBody' });
    } catch { /* malformed publisher JSON-LD is ignored */ }
  }
  const articlePatterns: Array<[RegExp, string]> = [
    [/<article\b[^>]*>([\s\S]*?)<\/article>/gi, 'article'],
    [/<[^>]*itemprop=["']articleBody["'][^>]*>([\s\S]*?)<\/[^>]+>/gi, 'itemprop_articleBody'],
    [/<main\b[^>]*>([\s\S]*?)<\/main>/gi, 'main'],
  ];
  for (const [pattern, source] of articlePatterns) {
    for (const match of html.matchAll(pattern)) {
      const text = cleanArticleMarkup(match[1]);
      if (text.length > 240) articleCandidates.push({ text, source });
    }
  }
  const bodyMarkup = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] || html;
  const fallbackText = cleanArticleMarkup(bodyMarkup);
  if (fallbackText.length > 240) articleCandidates.push({ text: fallbackText, source: 'clean_body_fallback' });
  articleCandidates.sort((a, b) => {
    const priority = (source: string) => source === 'article' ? 5 : source === 'itemprop_articleBody' ? 4 : source === 'jsonld_articleBody' ? 3 : source === 'main' ? 2 : 1;
    return (b.text.length + priority(b.source) * 500) - (a.text.length + priority(a.source) * 500);
  });
  const selectedArticle = articleCandidates[0];
  if (selectedArticle) {
    out.text = selectedArticle.text.slice(0, 80000);
    out.extractionStatus = selectedArticle.source;
  } else {
    out.text = fallbackText.slice(0, 80000);
    out.extractionStatus = fallbackText.length >= 240 ? 'clean_body_fallback' : 'insufficient';
  }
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
  if (!out.title && !out.description && !out.image && !out.text) return { blocked: true };
  return out;
}

// A 429 cooldown is scoped to the upstream host and this Worker isolate.
// It never couples Google, Bing, Tavily, Serper, or Firecrawl to one another.
const upstreamRateLimitCooldowns = new Map<string, { until: number; retryAfterSeconds: number }>();

function parseRetryAfterSeconds(value: string | null): number {
  if (!value) return 60;
  const numeric = Number(value.trim());
  if (Number.isFinite(numeric) && numeric >= 0) return Math.max(1, Math.min(86400, Math.ceil(numeric)));
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) return Math.max(1, Math.min(86400, Math.ceil((timestamp - Date.now()) / 1000)));
  return 60;
}

async function fetchRetry(url: string, opts: any = {}, retries = 2) {
  let hostname = 'unknown';
  try { hostname = new URL(url).hostname.toLowerCase(); } catch { /* do not log malformed URLs */ }
  const { onHttpError, signal: initialSignal, ...requestOptions } = opts || {};
  const notifyHttpError = (details: any) => {
    try { if (typeof onHttpError === 'function') onHttpError(details); } catch { /* diagnostics must not break fetching */ }
  };
  const cooldown = upstreamRateLimitCooldowns.get(hostname);
  if (cooldown && cooldown.until > Date.now()) {
    const details = { hostname, status: 429, retryAfterSeconds: Math.max(1, Math.ceil((cooldown.until - Date.now()) / 1000)), retryAt: new Date(cooldown.until).toISOString(), fromCooldown: true };
    notifyHttpError(details);
    return null;
  }
  if (cooldown) upstreamRateLimitCooldowns.delete(hostname);
  for (let i = 0; i <= retries; i++) {
    try {
      const signal = i === 0 && initialSignal ? initialSignal : AbortSignal.timeout(12000);
      const response = await fetch(url, { ...requestOptions, signal });
      if (response.ok) return response;
      if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('Retry-After'));
        const until = Date.now() + retryAfterSeconds * 1000;
        upstreamRateLimitCooldowns.set(hostname, { until, retryAfterSeconds });
        const details = { hostname, status: 429, retryAfterSeconds, retryAt: new Date(until).toISOString(), fromCooldown: false };
        notifyHttpError(details);
        console.warn('[fetch-show-info] upstream_rate_limited', details);
        return null;
      }
      notifyHttpError({ hostname, status: response.status, fromCooldown: false });
      console.warn('[fetch-show-info] upstream_http_error', { hostname, status: response.status, attempt: i + 1 });
      return null;
    } catch (error) {
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      if (i < retries) {
        console.warn('[fetch-show-info] upstream_network_error', { hostname, errorName, attempt: i + 1 });
        await new Promise(resolve => setTimeout(resolve, 1000 * (i + 1)));
        continue;
      }
      console.error('[fetch-show-info] upstream_unavailable', { hostname, errorName, attempts: i + 1 });
      return null;
    }
  }
  return null;
}

export async function POST(request: NextRequest) {
  const requestId = crypto.randomUUID();
  let failureStage = 'database_initialization';
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  if (!hasCentralPermission(user, 'add_shows') && !hasCentralPermission(user, 'edit_shows')) {
    return NextResponse.json({ error: 'دسترسی غیرمجاز — حساب شما مجوز افزودن یا ویرایش برنامه را ندارد' }, { status: 403 });
  }
  const now = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(now / 60) * 60;
  const rate = await db.prepare(`INSERT INTO fetch_show_info_rate_limits (user_id, window_start, window_count)
    VALUES (?, ?, 1)
    ON CONFLICT(user_id) DO UPDATE SET
      window_start = excluded.window_start,
      window_count = CASE WHEN fetch_show_info_rate_limits.window_start = excluded.window_start
        THEN fetch_show_info_rate_limits.window_count + 1 ELSE 1 END
    WHERE fetch_show_info_rate_limits.window_start <> excluded.window_start
       OR fetch_show_info_rate_limits.window_count < 10
    RETURNING window_count`).bind(user.id, windowStart).first<{ window_count: number }>();
  if (!rate) return NextResponse.json({ error: 'تعداد درخواست‌های دریافت اطلاعات زیاد است؛ یک دقیقه دیگر دوباره تلاش کنید' },
    { status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store, private' } });
  try {
    failureStage = 'request_body';
    const requestBody = await request.json();
    const { url, category = '', showName = '', isDecor: explicitIsDecor, mode, skipDecorSearch = true } = requestBody || {};
    const rawDecorSearchContext = requestBody?.decorSearchContext && typeof requestBody.decorSearchContext === 'object'
      ? requestBody.decorSearchContext : {};
    const decorSearchContext = {
      textKeywords: Array.isArray(rawDecorSearchContext.textKeywords)
        ? [...new Set(rawDecorSearchContext.textKeywords.slice(0, 10).map((value: unknown) => cleanQuery(String(value || '')).slice(0, 80)).filter(Boolean))]
        : [],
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
      manualSearchQuery: cleanQuery(String(rawDecorSearchContext.manualSearchQuery || '')).slice(0, 1000),
      manualTextQuery: cleanQuery(String(rawDecorSearchContext.manualTextQuery || '')).slice(0, 420),
      imdbId: String(requestBody?.imdbId || requestBody?.imdbUrl || rawDecorSearchContext.imdbUrl || requestBody?.url || '').match(/\btt\d+\b/i)?.[0]?.toLowerCase() || '',
      searchTerms: Array.isArray(rawDecorSearchContext.searchTerms)
        ? rawDecorSearchContext.searchTerms.slice(0, 8).map((value: unknown) => cleanQuery(String(value || '')).slice(0, 80)).filter(Boolean)
        : [],
    };
    const isDecor = typeof explicitIsDecor === 'boolean'
      ? explicitIsDecor
      : /(?:^|[,،\s])(?:دکور|decor)(?:$|[,،\s])/i.test(String(category || ''));
    const info: Record<string, any> = { decorSearchRequested: isDecor };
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

    if (mode === 'decorTextOnly') {
      const decorTitle = String(showName || '').replace(/\s+/g, ' ').trim();
      if (!decorTitle) return NextResponse.json({ error: 'عنوان برنامه برای دریافت توضیحات دکور لازم است' }, { status: 400 });
      failureStage = 'decor_text_research';
      const requestedDecorTextProvider = requestBody?.decorTextProvider === 'pipeline' ? 'pipeline'
        : requestBody?.decorTextProvider === 'serper' || requestBody?.decorTextProvider === 'tavily' ? requestBody.decorTextProvider : 'web';
      let decorTextProvider: 'web' | 'serper' | 'tavily' = requestedDecorTextProvider === 'pipeline' ? 'tavily' : requestedDecorTextProvider;
      const selectedTextKeywords: string[] = decorSearchContext.textKeywords
        .map((value: unknown) => cleanQuery(String(value || ''))).filter(Boolean).slice(0, 10);
      const manualTextQuery = cleanQuery(String(decorSearchContext.manualTextQuery || '')).slice(0, 420);
      // Every query preserves the full programme name and TV-show/decor identity.
      // IMDb identifiers are never used as a search query or as a substitute for the title.
      const quoteSearchPhrase = (value: string) => '"' + String(value || '').replace(/["']/g, ' ').replace(/\s+/g, ' ').trim() + '"';
      const programmeTypeTerms = [...new Set([
        decorSearchContext.format, decorSearchContext.category, decorSearchContext.genres,
      ].flatMap(value => String(value || '').split(/[,،;؛|]+/)).map(value => cleanQuery(value)).filter(Boolean))].slice(0, 12);
      const baseDecorQuery = [quoteSearchPhrase(decorTitle), '"TV show"', 'decor'].join(' ').slice(0, 1000);
      const apiDecorQuery = [baseDecorQuery, ...programmeTypeTerms].join(' ').slice(0, 1000);
      // The free-web primary query is immutable: exact full title + TV show + decor.
      // Selected filters remain available to the independent Tavily/Serper API lane.
      const freeWebQuery = decorTextProvider === 'web'
        ? baseDecorQuery
        : [...new Set([apiDecorQuery, ...selectedTextKeywords, manualTextQuery]
          .map(value => String(value || '').replace(/\s+/g, ' ').trim()).filter(Boolean))].join(' ').slice(0, 1000);
      const freeWebQueries = [...new Set([
        freeWebQuery,
        [baseDecorQuery, ...selectedTextKeywords].join(' '),
        baseDecorQuery + ' "set design"',
        baseDecorQuery + ' "production design"',
        baseDecorQuery + ' "studio interior"',
        manualTextQuery ? baseDecorQuery + ' ' + manualTextQuery : '',
      ].map(value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 1000)).filter(Boolean))].slice(0, 6);
      const programmeIdentity = baseDecorQuery;
      if (decorTextProvider === 'web') {
        // Primary path: multiple title-preserving Bing Web query lanes, two pages each. Public no-key indexes are
        // recovery paths only; no Tavily/Serper key is touched by this route.
        const query = freeWebQuery.slice(0, 1000);
        const diagnostics: any = {
          provider: 'bing-web-free+google-all-free+specialist', query, queries: freeWebQueries, pagesPerQuery: 2,
          pagesRequested: freeWebQueries.length * 2 + 3, pagesFetched: 0, bingSpecialistPagesRequested: 1, bingSpecialistPagesFetched: 0,
          googleAllPagesRequested: 2, googleAllPagesFetched: 0,
          rawSearchResults: 0, bingHtmlAnchors: 0, searchResults: 0, displayedSearchResults: 0,
          publicFallbackResults: 0, searxngFallbackResults: 0,
          rejectedIrrelevantCandidates: 0, publisherPagesRead: 0, fullTextPages: 0,
          blockedPages: 0, insufficientPages: 0, errors: [],
        };
        const safeBingResultUrl = (value: unknown): string => {
          try {
            let parsed = new URL(String(value || ''));
            if (/(^|\.)bing\.com$/i.test(parsed.hostname)) {
              const encoded = parsed.searchParams.get('u') || '';
              if (encoded.startsWith('a1')) {
                const base64Url = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
                const padded = base64Url.padEnd(Math.ceil(base64Url.length / 4) * 4, '=');
                const binary = atob(padded);
                const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
                parsed = new URL(new TextDecoder().decode(bytes));
              } else {
                const destination = parsed.searchParams.get('url') || parsed.searchParams.get('target') || '';
                if (!destination) return '';
                parsed = new URL(destination);
              }
            }
            if (/(^|\.)google\.com$/i.test(parsed.hostname)) {
              const destination = parsed.searchParams.get('q') || parsed.searchParams.get('url') || '';
              if (destination) parsed = new URL(destination);
            }
            return parsed.protocol === 'https:' && !isPrivateOrReservedHost(parsed.hostname) &&
              !/(^|\.)(?:bing|google)\.com$/i.test(parsed.hostname) ? parsed.href : '';
          } catch { return ''; }
        };
        const results: Array<{ title: string; url: string; snippet: string; pageNumber: number; engine: 'bing' | 'google' }> = [];
        const addSearchResult = (item: { title?: string; url?: string; snippet?: string; pageNumber?: number; engine?: 'bing' | 'google' }) => {
          const title = String(item.title || '').replace(/\s+/g, ' ').trim().slice(0, 300);
          const url = safeBingResultUrl(item.url);
          if (!title || !url || results.some(existing => existing.url === url)) return;
          results.push({
            title, url, snippet: String(item.snippet || '').slice(0, 1600),
            pageNumber: Number(item.pageNumber || 1),
            engine: item.engine || 'bing',
          });
          diagnostics.rawSearchResults += 1;
        };
        for (let queryIndex = 0; queryIndex < freeWebQueries.length; queryIndex += 1) {
          const laneQuery = freeWebQueries[queryIndex];
          for (const pageNumber of [1, 2]) {
            const first = pageNumber === 1 ? 1 : 11;
            try {
              const endpoint = 'https://www.bing.com/search?q=' + encodeURIComponent(laneQuery) + '&count=10&first=' + first;
              const response = await fetchRetry(endpoint, {
                headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
                signal: AbortSignal.timeout(10000),
              }, 1);
              if (!response) { diagnostics.errors.push('BING_WEB_QUERY_' + (queryIndex + 1) + '_PAGE_' + pageNumber + '_UNAVAILABLE'); continue; }
              diagnostics.pagesFetched += 1;
              const html = (await response.text()).slice(0, 2500000);
              const anchors = [...html.matchAll(/<h2\b[^>]*>\s*<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
              diagnostics.bingHtmlAnchors += anchors.length;
              for (const anchor of anchors) {
                const href = anchor[1].match(/\bhref=[\\"']([^\\"']+)[\\"']/i)?.[1] || '';
                const title = decodeHtml(anchor[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
                const after = html.slice((anchor.index || 0) + anchor[0].length, (anchor.index || 0) + anchor[0].length + 2600);
                const snippetMarkup = after.match(/<(?:p|div)\b[^>]*class=[\\"'][^\\"']*(?:b_caption|b_snippet|b_lineclamp|snippet)[^\\"']*[\\"'][^>]*>([\s\S]*?)<\/(?:p|div)>/i)?.[1]
                  || after.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '';
                const snippet = decodeHtml(snippetMarkup.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
                addSearchResult({ title, url: decodeHtml(href), snippet, pageNumber, engine: 'bing' });
              }
              if (!anchors.length) diagnostics.errors.push('BING_WEB_QUERY_' + (queryIndex + 1) + '_PAGE_' + pageNumber + '_NO_RESULT_HEADINGS');
            } catch (error) {
              diagnostics.errors.push('BING_WEB_QUERY_' + (queryIndex + 1) + '_PAGE_' + pageNumber + '_ERROR:' + String(error instanceof Error ? error.message : error).slice(0, 100));
            }
          }
        }

        // Add one independent site-scoped search lane for the specialist
        // broadcast/set-design publishers; the exact phrase lane above stays unchanged.
        const specialistTextDomains = [
          'newscaststudio.com', 'eiw.ca', 'ddgtv.com', 'tvs.com.tr',
          'setheasterdesign.com', 'michaelgilldesigns.com', 'jackmorton.com',
          'fenhagendesign.com', 'studiozier.com', 'mediastyles.de',
          'scottfleary.com', 'behance.net',
        ];
        const specialistTextQuery = freeWebQuery + ' (' + specialistTextDomains.map(domain => 'site:' + domain).join(' OR ') + ')';
        try {
          const endpoint = 'https://www.bing.com/search?q=' + encodeURIComponent(specialistTextQuery) + '&count=10';
          const response = await fetchRetry(endpoint, {
            headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
            signal: AbortSignal.timeout(9000),
          }, 0);
          if (!response) diagnostics.errors.push('BING_SPECIALIST_WEB_UNAVAILABLE');
          else {
            diagnostics.bingSpecialistPagesFetched = 1;
            const html = (await response.text()).slice(0, 1800000);
            const anchors = [...html.matchAll(/<h2\b[^>]*>\s*<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
            for (const anchor of anchors) {
              const href = anchor[1].match(/\bhref=["']([^"']+)["']/i)?.[1] || '';
              const title = decodeHtml(anchor[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
              const after = html.slice((anchor.index || 0) + anchor[0].length, (anchor.index || 0) + anchor[0].length + 2200);
              const snippet = decodeHtml((after.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
              addSearchResult({ title, url: decodeHtml(href), snippet, pageNumber: 3, engine: 'bing' });
            }
          }
        } catch (error) {
          diagnostics.errors.push('BING_SPECIALIST_WEB_ERROR:' + String(error instanceof Error ? error.message : error).slice(0, 100));
        }

        // Google All is a second independent public web index. It receives
        // both the unchanged exact phrase and a separate specialist-domain query.
        try {
          const endpoint = 'https://www.google.com/search?q=' + encodeURIComponent(freeWebQuery) + '&num=10&filter=0';
          const response = await fetchRetry(endpoint, {
            headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
            signal: AbortSignal.timeout(10000),
            onHttpError: (details: any) => {
              diagnostics.httpStatus = details.status;
              if (details.status === 429) {
                diagnostics.rateLimited = true;
                diagnostics.retryAfterSeconds = details.retryAfterSeconds;
                diagnostics.retryAt = details.retryAt;
                diagnostics.errors.push('GOOGLE_HTTP_429');
              } else diagnostics.errors.push('GOOGLE_HTTP_' + details.status);
            },
          }, 1);
          if (!response) {
            if (!diagnostics.rateLimited) diagnostics.errors.push('GOOGLE_ALL_UNAVAILABLE');
          } else {
            const html = (await response.text()).slice(0, 2500000);
            const anchors = [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]{0,2200}?<h3\b[^>]*>([\s\S]*?)<\/h3>[\s\S]{0,1200}?<\/a>/gi)];
            const seenGoogle = new Set<string>();
            for (const match of anchors) {
              const href = decodeHtml(match[1]);
              const title = decodeHtml(match[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
              const snippet = decodeHtml(match[0].replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
                .replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ').trim()).slice(0, 1600);
              if (!title || !href || seenGoogle.has(href)) continue;
              seenGoogle.add(href);
              addSearchResult({ title, url: href, snippet, pageNumber: 1, engine: 'google' });
              if (seenGoogle.size >= 10) break;
            }
            diagnostics.googleAllPagesFetched = 1;
            diagnostics.googleAllResults = seenGoogle.size;
            if (!seenGoogle.size) diagnostics.errors.push('GOOGLE_ALL_NO_RESULT_CARDS');
          }
        } catch (error) {
          diagnostics.errors.push('GOOGLE_ALL_ERROR:' + String(error instanceof Error ? error.message : error).slice(0, 100));
        }
        try {
          const endpoint = 'https://www.google.com/search?q=' + encodeURIComponent(specialistTextQuery) + '&num=10&filter=0';
          const response = await fetchRetry(endpoint, {
            headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
            signal: AbortSignal.timeout(9000),
            onHttpError: (details: any) => {
              diagnostics.specialistHttpStatus = details.status;
              if (details.status === 429) {
                diagnostics.rateLimited = true;
                diagnostics.retryAfterSeconds = details.retryAfterSeconds;
                diagnostics.retryAt = details.retryAt;
                diagnostics.errors.push('GOOGLE_SPECIALIST_HTTP_429');
              } else diagnostics.errors.push('GOOGLE_SPECIALIST_HTTP_' + details.status);
            },
          }, 0);
          if (!response) {
            if (!diagnostics.rateLimited) diagnostics.errors.push('GOOGLE_SPECIALIST_ALL_UNAVAILABLE');
          } else {
            diagnostics.googleAllPagesFetched += 1;
            const html = (await response.text()).slice(0, 2200000);
            const anchors = [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]{0,2200}?<h3\b[^>]*>([\s\S]*?)<\/h3>[\s\S]{0,1200}?<\/a>/gi)];
            for (const match of anchors) {
              const href = decodeHtml(match[1]);
              const title = decodeHtml(match[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
              const snippet = decodeHtml(match[0].replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
                .replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ').trim()).slice(0, 1600);
              if (title && href) addSearchResult({ title, url: href, snippet, pageNumber: 2, engine: 'google' });
            }
          }
        } catch (error) {
          diagnostics.errors.push('GOOGLE_SPECIALIST_ALL_ERROR:' + String(error instanceof Error ? error.message : error).slice(0, 100));
        }

        // If Bing's HTML parser or its exact-title snippets yield too few
        // candidates, recover through independent public indexes. Social queries
        // explicitly target public/indexed Instagram and Facebook pages.
        const fallbackQueries = [...new Set([
          programmeIdentity,
          programmeIdentity + ' site:instagram.com',
          programmeIdentity + ' site:facebook.com',
          ...freeWebQueries.slice(1),
        ])].map(value => value.slice(0, 1000));
        if (results.length < 6 && db) {
          const fallback = await searchPublicDecorFallbackSources(db, fallbackQueries).catch(error => {
            diagnostics.errors.push('BING_PUBLIC_FALLBACK_FAILED');
            console.warn('[fetch-show-info] Bing public fallback unavailable', error instanceof Error ? error.name : 'unknown');
            return [];
          });
          diagnostics.publicFallbackResults = fallback.length;
          for (const item of fallback) addSearchResult({
            title: item.title, url: item.url, snippet: item.snippet,
            pageNumber: 2 + Number(item.lane || 0),
          });
          if (fallback.length) diagnostics.errors.push('BING_PUBLIC_WEB_FALLBACK_USED');
        }
        if (results.length < 3 && db) {
          const searx = await searchSearxngDecorFallbackSources(db, fallbackQueries).catch(error => {
            diagnostics.errors.push('SEARXNG_PUBLIC_FALLBACK_FAILED');
            console.warn('[fetch-show-info] SearXNG free-web fallback unavailable', error instanceof Error ? error.name : 'unknown');
            return [];
          });
          diagnostics.searxngFallbackResults = searx.length;
          for (const item of searx) addSearchResult({
            title: item.title, url: item.url, snippet: item.snippet,
            pageNumber: 5 + Number(item.lane || 0),
          });
          if (searx.length) diagnostics.errors.push('SEARXNG_PUBLIC_WEB_FALLBACK_USED');
        }

        diagnostics.searchResults = results.length;
        const sources: any[] = [];
        const reviewCandidates: any[] = [];
        const bingQueue = results.filter(item => item.engine === 'bing');
        const googleQueue = results.filter(item => item.engine === 'google');
        const selectedResults: typeof results = [];
        while (selectedResults.length < 20 && (bingQueue.length || googleQueue.length)) {
          if (bingQueue.length) selectedResults.push(bingQueue.shift()!);
          if (googleQueue.length && selectedResults.length < 10) selectedResults.push(googleQueue.shift()!);
        }
        diagnostics.displayedSearchResults = selectedResults.length;
        diagnostics.bingResults = results.filter(item => item.engine === 'bing').length;
        for (let offset = 0; offset < selectedResults.length; offset += 5) {
          const batch = await Promise.all(selectedResults.slice(offset, offset + 5).map(async item => {
            try {
              const pageUrl = new URL(item.url);
              if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname)) return { item, status: 'blocked' as const };
              const page = await scrapeGenericPage(pageUrl, 14000, 1);
              if (page.blocked) return { item, status: 'blocked' as const };
              const text = String(page.text || '').trim();
              if (text.length < 240) return { item, status: 'insufficient' as const, page };
              return { item, status: 'ok' as const, page };
            } catch { return { item, status: 'blocked' as const }; }
          }));
          for (const result of batch) {
            diagnostics.publisherPagesRead += 1;
            if (result.status === 'blocked') {
              diagnostics.blockedPages += 1;
              if (!isProgrammeSpecificDecorSource({ title: result.item.title, snippet: result.item.snippet, url: result.item.url }, [decorTitle])) {
                diagnostics.rejectedIrrelevantCandidates += 1;
                continue;
              }
              reviewCandidates.push({
                title: result.item.title, url: result.item.url, snippet: result.item.snippet,
                reason: 'Bing این صفحه را برای عبارت کامل پیدا کرده، اما سرور بانک‌رسانه نتوانست متن کامل ناشر را واکشی کند؛ نتیجه و خلاصهٔ Bing برای بررسی نمایش داده می‌شود.',
                status: 'page_unavailable', pageNumber: result.item.pageNumber,
              });
              sources.push({
                title: result.item.title, url: result.item.url,
                excerpt: String(result.item.snippet || 'صفحهٔ ناشر از سرور قابل دریافت نبود.'),
                originalExcerpt: String(result.item.snippet || ''),
                translationStatus: 'untranslated', extractionStatus: 'search_result_snippet',
                extractedCharacters: String(result.item.snippet || '').length, pageNumber: result.item.pageNumber,
                sourceType: 'free-web-' + result.item.engine, decorImages: [], seasonLabel: '',
              });
              continue;
            }
            const page = result.page || {};
            const fullText = String(page.text || '').trim();
            const excerpt = fullText || String(result.item.snippet || '');
            if (!isProgrammeSpecificDecorSource({
              title: String(page.title || result.item.title), snippet: String(result.item.snippet || ''),
              url: result.item.url, pageTitle: String(page.title || ''), pageText: excerpt,
            }, [decorTitle])) {
              diagnostics.rejectedIrrelevantCandidates += 1;
              continue;
            }
            if (result.status === 'insufficient') {
              diagnostics.insufficientPages += 1;
              reviewCandidates.push({
                title: String(page.title || result.item.title), url: result.item.url,
                snippet: excerpt,
                reason: 'Bing این صفحه را برای عبارت کامل پیدا کرده، اما متن کامل صفحه قابل استخراج نبود؛ خلاصه یا متن موجود برای بررسی نمایش داده می‌شود.',
                status: 'insufficient_article_text', pageNumber: result.item.pageNumber,
              });
            } else {
              diagnostics.fullTextPages += 1;
            }
            // Bing's exact phrase ranking is the relevance filter. Keep every
            // result from its first two pages; publisher text can omit the query
            // phrase even when the page is a valid result for that search.
            sources.push({
              title: String(page.title || result.item.title).slice(0, 300),
              url: result.item.url, excerpt, originalExcerpt: excerpt,
              translationStatus: 'untranslated',
              extractionStatus: String(page.extractionStatus || (fullText ? 'article_text' : 'search_result_snippet')),
              extractedCharacters: excerpt.length, pageNumber: result.item.pageNumber,
              sourceType: 'free-web-' + result.item.engine,
              decorImages: (Array.isArray(page.images) ? page.images : []).slice(0, 12).map((image: any) => ({
                url: image.url, sourceUrl: result.item.url,
                description: [page.title, image.alt].filter(Boolean).join(' — ').slice(0, 1200),
                licenseStatus: 'unknown', license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
              })),
              seasonLabel: '',
            });
          }
        }
        const translationFields: Record<string, string> = {};
        const translationRestorers: Record<string, (value: string) => string> = {};
        sources.forEach((source, index) => {
          const key = 'bing_source_' + index;
          const original = String(source.excerpt || '').slice(0, 2600);
          const protectedText = protectProgrammeTitle(original, decorTitle);
          translationFields[key] = protectedText.text;
          translationRestorers[key] = protectedText.restore;
        });
        const translationResult = Object.keys(translationFields).length
          ? await translateDecorFields(translationFields)
          : { translations: {}, warnings: [], translatedCount: 0, serviceError: false, engine: 'none' as const };
        let translationSkipped = 0;
        const translatedSources = sources.map((source, index) => {
          const key = 'bing_source_' + index;
          const original = String(source.excerpt || '');
          const translated = String(translationResult.translations[key] || '').trim();
          const candidate = translated || original;
          const restored = translationRestorers[key] ? translationRestorers[key](candidate) : candidate;
          const cleanTranslated = stripCjkText(restored).trim();
          const persianCount = (cleanTranslated.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
          const latinCount = (cleanTranslated.match(/[A-Za-z]/g) || []).length;
          const isPersianTranslation = persianCount >= 3 && persianCount >= Math.ceil(latinCount * 0.25);
          if (!isPersianTranslation) translationSkipped += 1;
          return {
            ...source,
            excerpt: isPersianTranslation ? cleanTranslated : stripCjkText(original).trim(),
            translationStatus: isPersianTranslation ? 'translated' : 'untranslated',
          };
        });
        const acceptedTextSources = translatedSources.slice(0, 10);
        info.decorResearch = {
          sources: acceptedTextSources, reviewCandidates,
          diagnostics: {
            ...diagnostics, selectedKeywords: selectedTextKeywords, acceptedTextSources: acceptedTextSources.length,
            sourceGroups: ['Bing Web و Google All با عبارت اصلی، جست‌وجوی مستقل دامنه‌های تخصصی طراحی دکور؛ حداکثر ۱۰ نتیجهٔ ترکیبی'],
            translationEngine: translationResult.engine,
            translationWarnings: translationResult.warnings,
            translationSkipped, notInspectedCandidates: 0,
          },
        };
        info.decorTextSuggestions = acceptedTextSources;
        return NextResponse.json({ info }, { headers: { 'Cache-Control': 'no-store, private' } });
      }
      const decorQueries = [freeWebQuery];
      const providerSearchFailure: string[] = [];
      let providerSearch = db ? await searchDecorResearchSources(db, decorQueries, decorTextProvider).catch(error => {
        const message = error instanceof Error ? error.message : String(error || '');
        const diagnostic = message.match(/(?:SERPER|TAVILY)_[A-Z0-9_]+/)?.[0] || 'DECOR_PROVIDER_REQUEST_FAILED';
        providerSearchFailure.push(diagnostic);
        console.warn('[fetch-show-info] decor text search unavailable', diagnostic);
        return null;
      }) : null;
      // API pipeline: Tavily is always first. Serper is called only if Tavily
      // returns no candidate carrying the exact programme title and decor evidence.
      if (requestedDecorTextProvider === 'pipeline') {
        const tavilyHasUsableTitleMatch = (providerSearch?.items || []).some((item: any) =>
          hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle]));
        if (!tavilyHasUsableTitleMatch && db) {
          const serperSearch = await searchDecorResearchSources(db, decorQueries, 'serper').catch(error => {
            const message = error instanceof Error ? error.message : String(error || '');
            const diagnostic = message.match(/SERPER_[A-Z0-9_]+/)?.[0] || 'SERPER_REQUEST_FAILED';
            providerSearchFailure.push(diagnostic);
            return null;
          });
          if (serperSearch) {
            providerSearch = serperSearch;
            decorTextProvider = 'serper';
          }
        }
      }
      const safeCandidateUrl = (value: unknown): string => {
        try {
          const url = new URL(String(value || ''));
          return url.protocol === 'https:' && !isPrivateOrReservedHost(url.hostname) ? url.href : '';
        } catch { return ''; }
      };
      const inspectPages = async (items: any[], pageTimeoutMs = 6000) => {
        const output: any[] = [];
        for (let offset = 0; offset < items.length; offset += 6) {
          const batch = await Promise.all(items.slice(offset, offset + 6).map(async (item: any) => {
            try {
              const pageUrl = new URL(String(item.url || ''));
              if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname)) return { ...item, pageBlocked: true, unsafeUrl: true };
              const page = await scrapeGenericPage(pageUrl, pageTimeoutMs, 0);
              const publisherText = [page.description, page.text].filter(Boolean).join(' ').trim();
              const providerExcerpt = String(item.snippet || '').trim();
              const usableText = publisherText || providerExcerpt;
              return {
                ...item,
                pageTitle: String(page.title || item.title || ''),
                pageText: usableText.slice(0, 6500),
                pageImages: Array.isArray(page.images) ? page.images.slice(0, 12) : [],
                // Tavily can provide substantial raw_content even when the
                // publisher blocks our crawler. Preserve that text rather than
                // silently losing an otherwise useful search result.
                searchSnippetFallback: publisherText.length < 240 && providerExcerpt.length >= 240,
                pageBlocked: publisherText.length < 240 && providerExcerpt.length < 240,
              };
            } catch { return { ...item, pageBlocked: true }; }
          }));
          output.push(...batch);
        }
        return output;
      };
      const chooseLaneCandidates = (items: any[]) => {
        const byLane = new Map<number, Map<string, any[]>>();
        for (const item of items) {
          const lane = Number.isInteger(Number(item.lane)) ? Number(item.lane) : 0;
          const providers = byLane.get(lane) || new Map<string, any[]>();
          const provider = String(item.provider || 'unknown');
          const group = providers.get(provider) || [];
          if (group.length < 24) group.push(item);
          providers.set(provider, group);
          byLane.set(lane, providers);
        }
        const selected: any[] = [];
        for (let lane = 0; lane < decorQueries.length; lane += 1) {
          const providers = byLane.get(lane);
          if (!providers) continue;
          const queues = [...providers.values()];
          let added = true;
          while (added && queues.some(queue => queue.length)) {
            added = false;
            for (const queue of queues) {
              if (queue.length && selected.length < 24 && selected.filter(item => Number(item.lane) === lane).length < 24) {
                selected.push(queue.shift());
                added = true;
              }
            }
          }
        }
        return selected.slice(0, 24);
      };
      const rawInitialCandidates = Array.isArray(providerSearch?.items) ? providerSearch.items : [];
      const inspectedPaid = await inspectPages(chooseLaneCandidates(rawInitialCandidates));
      const inspectedPaidUrls = new Set(inspectedPaid.map(item => String(item.url || '')));
      const notInspectedPaid = rawInitialCandidates.filter(item => !inspectedPaidUrls.has(String(item.url || '')));
      let accepted = inspectedPaid.filter(item => !item.unsafeUrl && !item.pageBlocked && hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle]));
      let review = [
        ...inspectedPaid.filter(item => item.unsafeUrl || item.pageBlocked || !hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle])).map(item => ({
        title: String(item.title || 'منبع بدون عنوان').slice(0, 260), url: safeCandidateUrl(item.url),
        snippet: String(item.pageText || item.snippet || '').slice(0, 4500),
        decorImages: (Array.isArray(item.pageImages) ? item.pageImages : []).slice(0, 8).map((image: any) => ({ url: image.url, sourceUrl: item.url, description: [item.pageTitle, image.alt].filter(Boolean).join(' — ').slice(0, 1200), licenseStatus: 'unknown', license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است' })),
        reason: item.unsafeUrl ? 'نشانی منبع امن یا معتبر نبود؛ برای جلوگیری از بازکردن نشانی داخلی، پیوند آن نمایش داده نمی‌شود.'
          : item.pageBlocked ? 'صفحهٔ ناشر قابل دریافت نبود؛ نتیجه برای بررسی دستی نگه داشته شد.'
          : 'عنوان برنامه یا شواهد مشخص طراحی دکور در صفحهٔ کامل به‌اندازهٔ کافی تأیید نشد؛ برای بررسی دستی نگه داشته شد.',
        status: 'needs_review',
      })),
        ...notInspectedPaid.filter(item => hasExactProgrammeTitle(item, decorTitle)).map(item => ({
          title: String(item.title || 'منبع بدون عنوان').slice(0, 260),
          url: safeCandidateUrl(item.url),
          snippet: String(item.snippet || '').slice(0, 900),
          reason: 'این نتیجه از سرویس انتخاب‌شده دریافت شد، اما به‌دلیل سقف واکاوی صفحه در این درخواست هنوز صفحهٔ کاملش بررسی نشده است؛ متن اصلی برای بررسی دستی نگه داشته شد.',
          status: 'needs_review',
        })),
      ];
      const acceptedLanes = new Set(accepted.map(item => Number(item.lane)));
      const missingLaneIndexes = decorQueries.map((_, index) => index).filter(index => !acceptedLanes.has(index));
      let publicFallbackItems: any[] = [];
      let inspectedPublicFallbackCount = 0;
      let searxFallbackItems: any[] = [];
      let searxngFallbackTriggeredForLanes = 0;
      const freeSearchDiagnostics: string[] = [];
      if (db && requestedDecorTextProvider === 'web' && missingLaneIndexes.length) {
        const freeResults = await searchPublicDecorFallbackSources(db, missingLaneIndexes.map(index => decorQueries[index])).catch(error => {
          console.warn('[fetch-show-info] free decor fallback unavailable', error instanceof Error ? error.name : 'unknown');
          return [];
        });
        publicFallbackItems = freeResults.map(item => ({ ...item, lane: missingLaneIndexes[Number(item.lane)] ?? Number(item.lane) }));
        const inspectedFree = await inspectPages(chooseLaneCandidates(publicFallbackItems));
        inspectedPublicFallbackCount += inspectedFree.length;
        const inspectedFreeUrls = new Set(inspectedFree.map(item => String(item.url || '')));
        const notInspectedFree = publicFallbackItems.filter(item => !inspectedFreeUrls.has(String(item.url || '')));
        const freeAccepted = inspectedFree.filter(item => !item.unsafeUrl && !item.pageBlocked && hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle]));
        accepted = [...accepted, ...freeAccepted];
        review = [...review, ...inspectedFree.filter(item => item.unsafeUrl || item.pageBlocked || !hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle])).map(item => ({
          title: String(item.title || 'منبع بدون عنوان').slice(0, 260), url: safeCandidateUrl(item.url),
          snippet: String(item.pageText || item.snippet || '').slice(0, 4500),
          decorImages: (Array.isArray(item.pageImages) ? item.pageImages : []).slice(0, 8).map((image: any) => ({ url: image.url, sourceUrl: item.url, description: [item.pageTitle, image.alt].filter(Boolean).join(' — ').slice(0, 1200), licenseStatus: 'unknown', license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است' })),
          reason: item.unsafeUrl ? 'نشانی منبع امن یا معتبر نبود؛ پیوند آن نمایش داده نمی‌شود.'
            : item.pageBlocked ? 'صفحهٔ ناشر از مسیر رایگان قابل دریافت نبود؛ برای بررسی دستی نگه داشته شد.'
            : 'نتیجهٔ جست‌وجوی رایگان با هویت برنامه و شواهد طراحی دکور تأیید نشد؛ برای بررسی دستی نگه داشته شد.',
          status: 'needs_review',
        }))];
        review = [...review, ...notInspectedFree.filter(item => hasExactProgrammeTitle(item, decorTitle)).map(item => ({
          title: String(item.title || 'منبع بدون عنوان').slice(0, 260), url: safeCandidateUrl(item.url),
          snippet: String(item.snippet || '').slice(0, 700),
          reason: 'این نتیجه از جست‌وجوی رایگان دریافت شد، اما به‌دلیل سقف تعداد واکاوی صفحه در این درخواست هنوز صفحهٔ کاملش بررسی نشده است؛ برای بررسی دستی نگه داشته شد.',
          status: 'needs_review',
        }))];
        const acceptedFreeLanes = new Set(freeAccepted.map(item => Number(item.lane)));
        const missingAfterFree = missingLaneIndexes.filter((originalLane, localIndex) =>
          !acceptedFreeLanes.has(originalLane) && !acceptedLanes.has(originalLane)
        );
        if (missingAfterFree.length) {
          searxngFallbackTriggeredForLanes = missingAfterFree.length;
          const searxResults = await searchSearxngDecorFallbackSources(db, missingAfterFree.map(index => decorQueries[index])).catch(error => {
            const message = error instanceof Error ? error.message : String(error || '');
            const diagnostic = message.match(/SEARXNG_(?:DIRECTORY_HTTP|HTTP)_\d+/)?.[0] || 'SEARXNG_UNAVAILABLE';
            freeSearchDiagnostics.push(diagnostic);
            console.warn('[fetch-show-info] public SearXNG fallback unavailable', diagnostic);
            return [];
          });
          const mappedSearx = searxResults.map(item => ({
            ...item,
            lane: missingAfterFree[Number(item.lane)] ?? Number(item.lane),
          }));
          searxFallbackItems = mappedSearx;
          if (!searxFallbackItems.length) freeSearchDiagnostics.push('SEARXNG_NO_RESULTS_OR_UNAVAILABLE');
          const inspectedSearx = await inspectPages(chooseLaneCandidates(mappedSearx), 4000);
          inspectedPublicFallbackCount += inspectedSearx.length;
          const searxAccepted = inspectedSearx.filter(item => !item.unsafeUrl && !item.pageBlocked && hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle]));
          accepted = [...accepted, ...searxAccepted];
          review = [...review, ...inspectedSearx.filter(item => item.unsafeUrl || item.pageBlocked || !hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle])).map(item => ({
            title: String(item.title || 'منبع بدون عنوان').slice(0, 260), url: safeCandidateUrl(item.url),
            snippet: String(item.pageText || item.snippet || '').slice(0, 4500),
            decorImages: (Array.isArray(item.pageImages) ? item.pageImages : []).slice(0, 8).map((image: any) => ({ url: image.url, sourceUrl: item.url, description: [item.pageTitle, image.alt].filter(Boolean).join(' — ').slice(0, 1200), licenseStatus: 'unknown', license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است' })),
            reason: item.unsafeUrl ? 'نشانی منبع امن یا معتبر نبود؛ پیوند آن نمایش داده نمی‌شود.'
              : item.pageBlocked ? 'صفحهٔ ناشر از نمونهٔ عمومی SearXNG قابل دریافت نبود؛ برای بررسی دستی نگه داشته شد.'
              : 'نتیجهٔ SearXNG پس از بررسی صفحه، شواهد کافی برای تأیید دکور نداشت؛ برای بررسی دستی نگه داشته شد.',
            status: 'needs_review',
          }))];
        }
      }
      const sourceItems = [...new Map(accepted.map(item => [item.url, item])).values()].slice(0, 12);
      const reviewCandidates = [...new Map(review.map(item => [item.url || item.title, item])).values()].slice(0, 72);
      const translationFields: Record<string, string> = {};
      const translationRestorers: Record<string, (value: string) => string> = {};
      sourceItems.forEach((item, index) => {
        const key = 'source_' + index;
        const combined = [String(item.title || 'منبع دکور').slice(0, 180), String(item.pageText || item.snippet || '').slice(0, 2600)].filter(Boolean).join('\n');
        const protectedText = protectProgrammeTitle(combined, decorTitle);
        translationFields[key] = protectedText.text;
        translationRestorers[key] = protectedText.restore;
      });
      const translationResult = Object.keys(translationFields).length
        ? await translateDecorFields(translationFields)
        : { translations: {}, warnings: [], translatedCount: 0, serviceError: false, engine: 'none' as const };
      const translatedSources: any[] = [];
      let translationSkipped = 0;
      sourceItems.forEach((item, index) => {
        const key = 'source_' + index;
        const originalText = [String(item.title || 'منبع دکور').slice(0, 180), String(item.pageText || item.snippet || '').slice(0, 2600)].filter(Boolean).join('\n');
        const translated = String(translationResult.translations[key] || '').trim();
        const translationCandidate = translated || originalText;
        const restoredRaw = translationRestorers[key] ? translationRestorers[key](translationCandidate) : translationCandidate;
        // Remove only unsupported CJK characters; preserve all remaining English or mixed-language text.
        const translatedRestored = stripCjkText(restoredRaw).trim();
        const persianCount = (translatedRestored.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
        const latinCount = (translatedRestored.match(/[A-Za-z]/g) || []).length;
        // Programme names and technical terms may remain Latin in an otherwise valid Persian translation.
        const isPersianTranslation = persianCount >= 3 && persianCount >= Math.ceil(latinCount * 0.25);
        // If the translation is incomplete or failed, show the untouched original source instead.
        const restored = isPersianTranslation ? translatedRestored : stripCjkText(originalText).trim();
        if (!restored) { translationSkipped += 1; return; }
        if (!isPersianTranslation) translationSkipped += 1;
        const parts = restored.split(/\n+/).map(part => part.trim()).filter(Boolean);
        const title = (parts.length > 1 && isPersianTranslation ? parts[0] : String(item.title || parts[0] || 'منبع دکور')).slice(0, 300);
        const excerpt = (parts.length > 1 ? parts.slice(1).join('\n') : restored).slice(0, 4500);
        const provider = String(item.provider || '');
        translatedSources.push({
          title, url: item.url, excerpt, originalExcerpt: String(item.pageText || item.snippet || '').slice(0, 1800),
          translationStatus: isPersianTranslation ? 'translated' : 'untranslated',
          decorImages: (Array.isArray(item.pageImages) ? item.pageImages : []).slice(0, 8).map((image: any) => ({ url: image.url, sourceUrl: item.url, description: [item.pageTitle, image.alt].filter(Boolean).join(' — ').slice(0, 1200), licenseStatus: 'unknown', license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است' })),
          sourceType: provider === 'serper' ? 'serper-decor-web' : provider === 'tavily' ? 'tavily-decor-text' : 'free-web-' + provider,
          seasonLabel: '',
        });
      });
      const allRaw = [...rawInitialCandidates, ...publicFallbackItems, ...searxFallbackItems];
      const providerNames = [...new Set(allRaw.map(item => String(item.provider || '')).filter(Boolean))];
      info.decorResearch = {
        sources: translatedSources.slice(0, 12), reviewCandidates,
        diagnostics: {
          provider: providerNames.join('+') || 'none',
          query: freeWebQuery,
          pagesRequested: providerSearch?.pagesRequested || 2,
          pagesFetched: providerSearch?.pagesFetched || 0,
          resultWindow: providerSearch?.resultWindow || 20,
          configured: providerSearch?.configuredProviders || [], errors: [...(providerSearch?.providerErrors || []), ...providerSearchFailure, ...freeSearchDiagnostics],
          rawCandidates: allRaw.length,
          searchResults: rawInitialCandidates.length,
          fullTextPages: sourceItems.length,
          blockedPages: inspectedPaid.filter(item => item.pageBlocked).length,
          insufficientPages: inspectedPaid.filter(item => !item.pageBlocked && String(item.pageText || '').trim().length < 240).length,
          serperCandidates: allRaw.filter(item => item.provider === 'serper').length,
          tavilyCandidates: allRaw.filter(item => item.provider === 'tavily').length,
          freeWebCandidates: publicFallbackItems.length,
          searxngCandidates: searxFallbackItems.length,
          candidates: sourceItems.length, accepted: sourceItems.length, needsReview: reviewCandidates.length,
          translationSkipped,
          inspectedCandidates: inspectedPaid.length + inspectedPublicFallbackCount,
          notInspectedCandidates: Math.max(0, allRaw.length - inspectedPaid.length - inspectedPublicFallbackCount),
          rejectedIrrelevantCandidates: Math.max(0, inspectedPaid.length + inspectedPublicFallbackCount - sourceItems.length - reviewCandidates.length),
          fallbackTriggeredForLanes: missingLaneIndexes.length,
          searxngFallbackTriggeredForLanes,
          queries: decorQueries,
          selectedKeywords: selectedTextKeywords,
          sourceGroups: ['جست‌وجوی وب بر اساس نام برنامه و کلیدواژه‌های انتخاب‌شده'],
          translationEngine: translationResult.engine, translationWarnings: translationResult.warnings,
          cached: !!providerSearch?.cached,
          imageCandidates: sourceItems.reduce((count, item) => count + (Array.isArray(item.pageImages) ? item.pageImages.length : 0), 0),
        },
      };
      info.decorTextSuggestions = info.decorResearch.sources;
      return NextResponse.json({ info }, { headers: { 'Cache-Control': 'no-store, private' } });
    }

    if (mode === 'decorOnly' || mode === 'decorResearch') {
      const decorTitle = String(showName || '').replace(/\s+/g, ' ').trim();
      if (!decorTitle) return NextResponse.json({ error: 'عنوان برنامه برای جست‌وجوی دکور لازم است' }, { status: 400 });
      failureStage = 'decor_web_research';
      const requestSearchTerms = [...new Set(
        Array.isArray(decorSearchContext.searchTerms) ? decorSearchContext.searchTerms : []
      )].slice(0, 8);
      const titleAliases = [...new Set([
        decorTitle,
        ...(Array.isArray(decorSearchContext.titleAliases) ? decorSearchContext.titleAliases : []),
      ])].slice(0, 5);
      let decorResearch: any = null;
      let decor: (DecorImageCandidate & { images: DecorImageCandidate[] }) | null = null;
      if (mode === 'decorResearch') {
        // Run web-text research and broad image discovery together. Once the
        // text sources arrive, inspect their pages for original studio images
        // only if the first image pass did not fill the six-image target.
        const [researchResult, initialDecor] = await Promise.all([
          fetchDecorWebResearch(decorTitle, { ...decorSearchContext, decorTextProvider: requestBody?.decorTextProvider || 'web' }, db),
          fetchDecorImage(decorTitle, '', {
            ...decorSearchContext,
            fastMode: true,
            maxCandidates: 20,
            searchTerms: requestSearchTerms,
            titleAliases,
            allowSocialSources: true,
          }),
        ]);
        decorResearch = researchResult;
        decor = initialDecor;
        const remainingImageSlots = Math.max(0, 20 - (decor?.images.length || 0));
        if (remainingImageSlots > 0 && Array.isArray(decorResearch?.sources) && decorResearch.sources.length) {
          const pageImages = await fetchDecorImage(decorTitle, '', {
            ...decorSearchContext,
            fastMode: true,
            pageOnly: true,
            maxCandidates: remainingImageSlots,
            searchTerms: [...requestSearchTerms, ...(decorResearch.searchTerms || [])].slice(0, 8),
            titleAliases,
            webResearchSources: decorResearch.sources,
            allowSocialSources: true,
          });
          const mergedImages = [...(decor?.images || []), ...(pageImages?.images || [])];
          const uniqueImages = [...new Map(mergedImages.map((item: any) => [item.url, item])).values()].slice(0, 20);
          if (uniqueImages.length) decor = { ...uniqueImages[0], images: uniqueImages };
        }
      } else {
        // Image provider is explicit: web, Serper Images, or Tavily Images. No cross-provider fallback.
        const requestedImageProvider = requestBody?.decorImageProvider === 'pipeline' ? 'pipeline'
          : requestBody?.decorImageProvider === 'serper' || requestBody?.decorImageProvider === 'tavily'
            ? requestBody.decorImageProvider : 'web';
        const imageProvider: 'web' | 'serper' | 'tavily' | 'pipeline' = requestedImageProvider;
        const manualQuery = cleanQuery(String(decorSearchContext.manualSearchQuery || '')).slice(0, 420);
        // Compose one literal phrase exactly as the manager expects Bing to search it:
        // programme title + selected image filters + optional custom phrase.
        const imageBaseQuery = [
          '"' + String(decorTitle).replace(/["']/g, ' ').replace(/\s+/g, ' ').trim() + '"',
          '"TV show"', 'decor',
          ...[decorSearchContext.format, decorSearchContext.category, decorSearchContext.genres]
            .flatMap((value: unknown) => String(value || '').split(/[,،;؛|]+/))
            .map((value: string) => cleanQuery(value)).filter(Boolean),
        ].join(' ');
        const imageQuery = [...new Set([imageBaseQuery, ...requestSearchTerms, manualQuery]
          .map(value => String(value || '').replace(/\s+/g, ' ').trim()).filter(Boolean))]
          .join(' ').slice(0, 1000);
        if (imageProvider === 'web') {
          // Free-web image discovery is a single direct Bing Images query.
          const webContext = {
            ...decorSearchContext,
            titleAliases,
            searchTerms: requestSearchTerms,
            manualSearchQuery: imageQuery,
          };
          // Keep the image lane independent: search Bing Images once with the
          // exact combined phrase and do not launch a separate broad text crawl.
          const bingDecor = await fetchDecorImage(decorTitle, '', {
            ...webContext, fastMode: true, maxCandidates: 20,
            searchTerms: [], allowSocialSources: true,
            exactBingImagesOnly: true, skipLegacySearch: true, searchDiagnosticsTarget: info,
          }).catch(() => null);
          const mergedWebImages = [...(bingDecor?.images || [])];
          const uniqueWebImages = [...new Map(mergedWebImages.map((item: any) => [item.url, item])).values()].slice(0, 20);
          decor = uniqueWebImages.length ? { ...uniqueWebImages[0], images: uniqueWebImages } : null;
          info.decorSearchDiagnostics = {
            provider: 'web', configured: true, cached: false,
            candidates: uniqueWebImages.length, fallbackUsed: false,
            bingImages: info.decorBingImageDiagnostics || null,
            googleImages: info.decorGoogleImageDiagnostics || null,
            bingWebPages: 0,
            publisherPageImages: 0,
            freeWebResearch: null,
            error: info.decorBingImageDiagnostics?.errors?.join(',') || null,
          };
        } else {
          const runImageProvider = async (provider: 'serper' | 'tavily') => {
            const selectedResults = db
              ? await searchDecorImagesWithTavily(db, imageQuery, provider).catch(error => ({
                  items: [], configured: false, cached: false, error: String(error).slice(0, 120), pagesRequested: 2, pagesFetched: 0,
                }))
              : { items: [], configured: false, cached: false, error: 'DATABASE_UNAVAILABLE', pagesRequested: 2, pagesFetched: 0 };
            const preloaded = (selectedResults.items || []).map((item: any) => ({
              url: item.url, sourceUrl: item.sourceUrl || '', description: item.description || '',
              provider: item.provider || (provider === 'serper' ? 'serper-images' : 'tavily-images'),
            }));
            const validated = preloaded.length ? await fetchDecorImage(decorTitle, '', {
              ...decorSearchContext, manualSearchQuery: imageQuery, fastMode: true, maxCandidates: 20, titleAliases,
              allowSocialSources: true, skipLegacySearch: true, preloadedImageCandidates: preloaded,
            }).catch(() => null) : null;
            return { selectedResults, validated };
          };
          let chosenProvider: 'serper' | 'tavily' = requestedImageProvider === 'serper' ? 'serper' : 'tavily';
          let outcome = await runImageProvider(chosenProvider);
          let fallbackUsed = false;
          if (requestedImageProvider === 'pipeline' && !outcome.validated?.images?.length) {
            chosenProvider = 'serper';
            outcome = await runImageProvider('serper');
            fallbackUsed = true;
          }
          decor = outcome.validated?.images?.length
            ? { ...outcome.validated.images[0], images: outcome.validated.images } : null;
          info.decorSearchDiagnostics = {
            provider: requestedImageProvider === 'pipeline' ? 'pipeline:' + chosenProvider : chosenProvider,
            configured: outcome.selectedResults.configured, cached: outcome.selectedResults.cached,
            error: outcome.selectedResults.error || null, query: imageQuery,
            candidates: outcome.selectedResults.items?.length || 0,
            validatedCandidates: outcome.validated?.images?.length || 0,
            pagesRequested: outcome.selectedResults.pagesRequested || 2,
            pagesFetched: outcome.selectedResults.pagesFetched ?? (outcome.selectedResults.items?.length ? 1 : 0),
            fallbackUsed,
          };
        }
        decorResearch = {
          sources: [], searchTerms: requestSearchTerms,
          diagnostics: {
            imageProvider,
            imageProviderCandidates: info.decorSearchDiagnostics?.candidates || 0,
            imageValidatedCandidates: info.decorSearchDiagnostics?.validatedCandidates ?? info.decorSearchDiagnostics?.candidates ?? 0,
            imageSearchStatus: decor?.images.length ? 'candidates_found' : 'no_candidates',
          },
        };
      }
      if (decor) {
        info.decorImage = decor.url;
        info.decorImageSource = decor.sourceUrl;
        info.decorImageDescription = decor.description;
        info.decorImages = decor.images.map((item: any) => {
          const evidence = String(item.description || '') + ' ' + String(item.sourceUrl || '');
          const season = (decorResearch?.seasons || []).find((entry: any) => {
            const numberMatch = evidence.match(new RegExp('\\b(?:season|series)\\s*' + entry.number + '\\b', 'i'));
            const year = [entry.premiereDate, entry.endDate].map((date: string) => date.match(/\b(?:19|20)\d{2}\b/)?.[0]).filter(Boolean);
            return !!numberMatch || year.some((value) => !!value && evidence.includes(value));
          });
          return { ...item, seasonLabel: season?.label || '' };
        });
      } else {
        info.decorImages = [];
      }
      if (decorResearch) {
        decorResearch.diagnostics.imageCandidates = decor?.images.length || 0;
        decorResearch.diagnostics.imageSearchStatus = decor ? 'candidates_found' : 'no_candidates';
        info.decorResearch = decorResearch;
        info.decorResearchMode = String(info.decorSearchDiagnostics?.provider || 'web');
      }
      return NextResponse.json({ info }, { headers: { 'Cache-Control': 'no-store, private', 'x-bankresaneh-info-resolver': 'web-decor-research-v2', 'x-request-id': requestId } });
    }
    let imdbEvidenceText = '';
    let omdbEvidenceText = '';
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
        failureStage = 'name_search_omdb';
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
                omdbEvidenceText = [
                  record.Title && record.Title !== 'N/A' ? 'Title: ' + record.Title : '',
                  record.Plot && record.Plot !== 'N/A' ? 'Plot: ' + record.Plot : '',
                  record.Type && record.Type !== 'N/A' ? 'Type: ' + record.Type : '',
                  record.Genre && record.Genre !== 'N/A' ? 'Genres: ' + record.Genre : '',
                  record.Country && record.Country !== 'N/A' ? 'Country: ' + record.Country : '',
                  record.Year && record.Year !== 'N/A' ? 'Year: ' + record.Year : '',
                  record.Runtime && record.Runtime !== 'N/A' ? 'Runtime: ' + record.Runtime : '',
                  record.Director && record.Director !== 'N/A' ? 'Director: ' + record.Director : '',
                  record.Actors && record.Actors !== 'N/A' ? 'Actors: ' + record.Actors : '',
                ].filter(Boolean).join('\n').slice(0, 4500);
                if (record.Title) info.title = record.Title;
                if (record.imdbID && /^tt\d+$/i.test(String(record.imdbID))) {
                  info.imdbUrl = 'https://www.imdb.com/title/' + String(record.imdbID).toLowerCase() + '/';
                }
                if (record.Type && record.Type !== 'N/A') info.imdbContentType = String(record.Type);
                if (record.Genre && record.Genre !== 'N/A') info.genres = String(record.Genre);
                if (record.Plot && record.Plot !== 'N/A') info.description = record.Plot;
                if (record.Poster && record.Poster !== 'N/A' && /^https:\/\//i.test(record.Poster)) {
                  info.programImage = record.Poster;
                  if (!isDecor) info.image = record.Poster;
                }
                if (record.Country && record.Country !== 'N/A') info.country = record.Country;
                if (record.Year && record.Year !== 'N/A') info.year = record.Year;
                if (record.Runtime && record.Runtime !== 'N/A') info.runtime = record.Runtime;
                if (record.Actors && record.Actors !== 'N/A') info.actors = record.Actors;
                if (record.Director && record.Director !== 'N/A') info.director = record.Director;
                if (record.Type && record.Type !== 'N/A') info.sourceType = record.Type;
                info.imdbUrl = `https://www.imdb.com/title/${first.imdbID}/`;
              }
            }
          }
        }
      } catch { /* OMDb unreachable — fall through to Wikipedia */ }

      // 2) Wikipedia search (English + Persian) — fill title/description/image if OMDb missed
      if (!info.title || !info.image) {
        failureStage = 'name_search_wikipedia';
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
      // The core metadata request can explicitly skip this optional, slower lookup;
      // the client then runs mode=decorOnly in the background after the form is populated.
      if (isDecor && !skipDecorSearch) {
        failureStage = 'name_decor_search';
        let decor: Awaited<ReturnType<typeof fetchDecorImage>> = null;
        try {
          decor = await fetchDecorImage(info.title || nameQuery, String(info.imdbUrl || '').match(/\btt\d+\b/i)?.[0] || '', buildDecorSearchContext(info, decorSearchContext, nameQuery));
        } catch (error) {
          console.warn('[fetch-show-info] optional_decor_search_failed', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
        }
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
        const researchImdbId = String(info.imdbUrl || '').match(/\btt\d+\b/i)?.[0] || '';
        failureStage = 'name_reference_research';
        try {
          info.research = await fetchProgramResearch(researchTitle, researchImdbId, db);
        } catch (error) {
          console.warn('[fetch-show-info] optional_reference_research_failed', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
          info.research = { sources: [], facts: { researchUnavailable: 'true' } };
        }
        const researchFacts = info.research?.facts || {};
        if (!info.year && researchFacts.tvmazeYearRange) info.year = String(researchFacts.tvmazeYearRange);
        if (!info.broadcastStatus && researchFacts.tvmazeStatus) info.broadcastStatus = String(researchFacts.tvmazeStatus);
        if (!info.runtime && researchFacts.tvmazeRuntime) info.runtime = String(researchFacts.tvmazeRuntime);
        applyStructuredResearchMetadata(info);
        if (omdbEvidenceText) {
          info.research.sources.unshift({
            type: 'omdb_title_metadata',
            title: (String(info.title || researchTitle).slice(0, 240) + (researchImdbId ? ' — رکورد متناظر IMDb' : ' — فراداده OMDb')).slice(0, 300),
            url: researchImdbId ? 'https://www.imdb.com/title/' + researchImdbId + '/' : 'https://www.omdbapi.com/',
            domain: researchImdbId ? 'imdb.com' : 'omdbapi.com',
            text: omdbEvidenceText,
            evidenceNote: researchImdbId
              ? 'Structured OMDb fields were retrieved using the exact IMDb title ID; this link opens the matching IMDb title page for human review.'
              : 'Structured OMDb record; a public title-specific review URL was not available.',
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
      if (!info.programImage && researchTitle) {
        failureStage = 'name_poster_fallback';
        let fallbackPoster: string | null = null;
        try { fallbackPoster = await fetchWikipediaShowImage(researchTitle); }
        catch (error) {
          console.warn('[fetch-show-info] optional_poster_lookup_failed', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
        }
        if (fallbackPoster) {
          info.programImage = fallbackPoster;
          if (!info.image) info.image = fallbackPoster;
          info.programImageSource = 'wikipedia-or-commons-title-match';
        }
      }
      applyStructuredResearchMetadata(info);
      applyProgramStructure(info);
      await ensurePersianProgrammeText(info);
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
        // A Commons file caption describes the image, not the programme.
        // Keep it attached to the image candidate and never inject it into
        // the programme description or content-summary fields.
        info.decorImageDescription = file.description || '';
        info.decorImageAttribution = [
          file.artist ? 'پدیدآور: ' + file.artist : '',
          file.date ? 'تاریخ ثبت: ' + file.date : '',
          file.license ? 'مجوز استفاده: ' + file.license : '',
          file.sourceUrl ? 'منبع تصویر: ' + file.sourceUrl : '',
        ].filter(Boolean).join('\n');
      }
      return NextResponse.json({ info }, { headers: { 'Cache-Control': 'no-store' } });
    }

    let resolvedImdbId = '';
    if (isImdb) {
      failureStage = 'imdb_title_resolution';
      const imdbMatch = parsed.pathname.match(/(?:^|\/)title\/(tt\d+)/i) || parsed.href.match(/\b(tt\d+)\b/i);
      const searchQuery = parsed.searchParams.get('q') || parsed.searchParams.get('s');
      let imdbId = imdbMatch?.[1] || '';
      if (!imdbId && searchQuery) {
        const initial = cleanQuery(searchQuery);
        const suggestion = await fetchRetry('https://v2.sg.media-imdb.com/suggestion/' + encodeURIComponent(initial.charAt(0).toLowerCase()) + '/' + encodeURIComponent(initial) + '.json', { headers: { 'User-Agent': UA, Accept: 'application/json' } }, 1);
        if (suggestion) { try { const data: any = await suggestion.json(); const exact = Array.isArray(data?.d) ? data.d.find((item: any) => normalizeTitle(String(item?.l || '')) === normalizeTitle(searchQuery)) : null; if (exact?.id) imdbId = String(exact.id); } catch { /* do not guess */ } }
      }
      if (!imdbId) return NextResponse.json({ error: 'لینک IMDb باید به صفحهٔ مشخص یک برنامه (tt...) اشاره کند؛ لینک جست‌وجو کافی نیست.' }, { status: 400 });
      resolvedImdbId = imdbId;
      // Metadata comes from IMDb itself. OMDb is queried only for poster artwork.
      failureStage = 'imdb_page_metadata';
      let imdbMetadata: Record<string, any> = {};
      try {
        imdbMetadata = await fetchIMDbTitleMetadata(imdbId);
      } catch (error) {
        console.warn('[fetch-show-info] imdb_page_unavailable', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
      }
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
      failureStage = 'imdb_omdb_fallback';
      let omdbResponse: Response | null = null;
      try {
        omdbResponse = await fetchRetry('https://www.omdbapi.com/?i=' + encodeURIComponent(imdbId) + '&apikey=' + encodeURIComponent(OMDB_API_KEY) + '&plot=full', {}, 1);
      } catch (error) {
        console.warn('[fetch-show-info] omdb_fallback_unavailable', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
      }
      if (omdbResponse) {
        try {
          const omdbRecord: any = await omdbResponse.json();
          if (omdbRecord?.Response === 'True') {
            omdbEvidenceText = [
              omdbRecord.Title && omdbRecord.Title !== 'N/A' ? 'Title: ' + omdbRecord.Title : '',
              omdbRecord.Plot && omdbRecord.Plot !== 'N/A' ? 'Plot: ' + omdbRecord.Plot : '',
              omdbRecord.Genre && omdbRecord.Genre !== 'N/A' ? 'Genres: ' + omdbRecord.Genre : '',
              omdbRecord.Type && omdbRecord.Type !== 'N/A' ? 'Type: ' + omdbRecord.Type : '',
              omdbRecord.Country && omdbRecord.Country !== 'N/A' ? 'Country: ' + omdbRecord.Country : '',
              omdbRecord.Year && omdbRecord.Year !== 'N/A' ? 'Year: ' + omdbRecord.Year : '',
              omdbRecord.Runtime && omdbRecord.Runtime !== 'N/A' ? 'Runtime: ' + omdbRecord.Runtime : '',
              omdbRecord.Director && omdbRecord.Director !== 'N/A' ? 'Director: ' + omdbRecord.Director : '',
              omdbRecord.Actors && omdbRecord.Actors !== 'N/A' ? 'Actors: ' + omdbRecord.Actors : '',
            ].filter(Boolean).join('\n').slice(0, 4500);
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
      // Normalize IMDb structured duration for the editor's runtime field.
      if (!info.runtime && info.duration) info.runtime = String(info.duration);
    }
    if (isWikipedia) {
      failureStage = 'wikipedia_page_metadata';
      try {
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
      } catch (error) {
        console.warn('[fetch-show-info] wikipedia_page_unavailable', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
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
    // Resolve poster, decor candidates and international programme research concurrently.
    // These are independent lookups once the canonical title is known; serial awaits
    // made the slowest optional image lookup delay every metadata field.
    const researchTitle = String(info.title || showName || '').trim();
    const posterTask = !info.programImage && !info.titleMismatch && researchTitle && (isImdb || isWikipedia)
      ? fetchWikipediaShowImage(researchTitle).catch((error) => {
          console.warn('[fetch-show-info] optional_poster_lookup_failed', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
          return null;
        })
      : Promise.resolve(null);
    const decorTask = !skipDecorSearch && isDecor && !info.decorImage && researchTitle
      ? fetchDecorImage(String(info.title || researchTitle), String(info.imdbUrl || url || '').match(/\btt\d+\b/i)?.[0] || '', buildDecorSearchContext(info, decorSearchContext, researchTitle)).catch((error) => {
          console.warn('[fetch-show-info] optional_decor_search_failed', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
          return null;
        })
      : Promise.resolve(null);
    const researchTask = researchTitle
      ? fetchProgramResearch(researchTitle, isImdb ? resolvedImdbId : String(info.imdbUrl || '').match(/\btt\d+\b/i)?.[0] || '', db).catch((error) => {
          console.warn('[fetch-show-info] optional_reference_research_failed', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
          return { sources: [], facts: { researchUnavailable: 'true' } };
        })
      : Promise.resolve({ sources: [], facts: {} });
    const [fallbackPoster, decorResult, researchResult] = await Promise.all([posterTask, decorTask, researchTask]);
    if (fallbackPoster && !info.programImage) {
      info.programImage = fallbackPoster;
      if (!info.image) info.image = fallbackPoster;
      info.programImageSource = 'wikipedia-or-commons-title-match';
    }
    if (decorResult && !info.decorImage) {
      info.decorImage = decorResult.url;
      info.decorImageSource = decorResult.sourceUrl;
      info.decorImageDescription = decorResult.description;
      info.decorImages = decorResult.images;
    }
    if (researchTitle) {
      info.research = researchResult;
      if (omdbEvidenceText) {
        info.research.sources.unshift({
          type: 'omdb_title_metadata',
          title: String(info.title || researchTitle).slice(0, 300),
          url: 'https://www.omdbapi.com/',
          domain: 'omdbapi.com',
          text: omdbEvidenceText,
          evidenceNote: 'Structured OMDb record retrieved by exact IMDb title ID; no API credential is included in the source URL.',
        });
      }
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
    failureStage = 'metadata_normalization';
    applyStructuredResearchMetadata(info);
    applyProgramStructure(info);
    failureStage = 'persian_translation';
    await ensurePersianProgrammeText(info);
    return NextResponse.json({ info }, { headers: { 'x-bankresaneh-info-resolver': 'next-route-v3', 'x-request-id': requestId } });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    console.error('[fetch-show-info] request_failed', { requestId, stage: failureStage, errorName });
    return NextResponse.json(
      { error: 'خطا در دریافت اطلاعات (شناسهٔ پیگیری: ' + requestId + ')', errorCode: 'FETCH_INFO_INTERNAL_ERROR', requestId },
      { status: 500, headers: { 'x-request-id': requestId, 'Cache-Control': 'no-store, private' } },
    );
  }
}
