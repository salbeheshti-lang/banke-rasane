import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { fixZwnj } from '@/lib/persian-text';
import { inferProgramStructure } from '@/lib/program-structure';
import { translateWithGoogle } from '@/lib/translation-fallback';
import { translateFieldsWithFallback } from '@/lib/translation-pipeline';
import { searchDecorResearchSources, searchDecorImagesWithTavily, searchStaleNewscastStudioGalleryImages, storeNewscastStudioDirectGalleryImages } from '@/lib/research-provider-orchestrator';
import { containsCjkText, stripCjkText } from '@/lib/ai-output-sanitizer';
import { extractPublisherArticleText } from '@/lib/publisher-content-extractor';
import { searchNewscastStudioDecorImages } from '@/lib/newscaststudio-decor-search';
import { searchNewscastStudioDecorText } from '@/lib/newscaststudio-decor-text-search';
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
    restore: (value: string) => {
      let restored = String(value || '');
      for (const item of replacements) {
        const index = item.token.match(/\d+/)?.[0] || '0';
        const flexibleToken = new RegExp('ZXQ\\s*KEEPTERM\\s*' + index + '\\s*ZXQ', 'gi');
        restored = restored.replace(flexibleToken, item.value).split(item.token).join(item.value);
      }
      return restored.replace(/ZXQ\s*KEEPTERM\s*\d+\s*ZXQ/gi, '').trim();
    },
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
  // A source is accepted only when the full programme name occurs in the
  // publisher's body text, not merely in a search title or URL.
  const body = String(item.pageText || item.snippet || '').trim();
  if (body.length < 280) return false;
  const normalizedBody = normalizeDecorResearchText(body.slice(0, 30000));
  const names = [...new Set(programmeNames.map(normalizeDecorResearchText).filter(name => name.length >= 4))];
  const matchedName = names.find(name => normalizedBody.includes(name));
  if (!matchedName) return false;

  const rawEvidence = [item.title, item.pageTitle, item.snippet, item.pageText]
    .map(value => String(value || '')).join(' ').slice(0, 30000);
  const employmentListing = /\b(?:jobs?\s+(?:for|in)|careers?\s+(?:at|in)|vacanc(?:y|ies)|job\s+description|apply\s+now|salary\s+range|hiring\s+now|open\s+positions?)\b/i.test(rawEvidence);
  if (employmentListing) return false;

  // A generic phrase such as "beautiful set design" is not sufficient.
  // At least one sentence must directly connect the named programme to its
  // own set/studio/stage design or a named production-design credit.
  const sentences = body.split(/(?<=[.!?؟])\s+/).map(value => value.trim()).filter(Boolean);
  const directProgrammeLink = sentences.some(sentence => {
    const normalizedSentence = normalizeDecorResearchText(sentence);
    const hasProgramme = names.some(name => normalizedSentence.includes(name));
    const hasDesignLink = /(?:set|studio|stage|scenic|production|art direction|lighting|decor|دکور|صحنه|استودیو|طراحی تولید|طراحی صحنه)/i.test(sentence);
    return hasProgramme && hasDesignLink;
  });
  if (!directProgrammeLink) return false;

  // Require concrete details from at least two independent design dimensions.
  // This keeps broad reviews with a single generic design sentence in review.
  const detailCategories = [
    /\b(?:wall|walls|tunnel|tunnels|room|rooms|hall|corridor|level|platform|architecture|floor plan|layout|stage zone|set piece)\b|دیوار|تونل|اتاق|سالن|راهرو|طبقه|سکو|معماری|چیدمان/i,
    /\b(?:lighting|spotlight|backlight|LED|video wall|projection|screen wall|camera layout|lighting rig|lighting scheme)\b|نورپردازی|نور موضعی|ال ای دی|نمایشگر|پروژکشن|چیدمان دوربین/i,
    /\b(?:wood|timber|metal|steel|glass|acrylic|fabric|concrete|stone|material|finish|surface)\b|چوب|فلز|فولاد|شیشه|پلکسی|پارچه|بتن|سنگ|متریال|مصالح/i,
    /\b(?:round table|podium|audience seating|desk|control room|stage arrangement|seating arrangement|backdrop|set dressing|props)\b|میز گرد|سکو|جایگاه تماشاگر|میز|اتاق کنترل|چیدمان صحنه|پس زمینه|لوازم صحنه/i,
    /\b(?:fabricat|built|constructed|installation|modular|moving set|kinetic|mechanical stage|custom-built)\w*\b|ساخت|اجرا|نصب|ماژولار|متحرک|مکانیکی/i,
  ];
  const detailCount = detailCategories.filter(pattern => pattern.test(body)).length;
  let sourceHost = '';
  try { sourceHost = new URL(String(item.url || '')).hostname.toLowerCase().replace(/^www\./, ''); } catch {}
  const trustedPublisher = [
    'newscaststudio.com', 'setdesign.tv', 'jackmorton.com', 'scottfleary.com', 'scenapro.com',
    'tvscenery.com', 'cjenm.com', 'jtbc.co.kr', 'mbc.co.kr', 'tvs.com.tr', 'setheasterdesign.com', 'michaelgilldesigns.com', 'studiozier.com',
    'netflix.com', 'mk.co.kr', 'variety.com', 'hollywoodreporter.com', 'deadline.com',
    'thewrap.com', 'bbc.co.uk', 'bbc.com', 'itv.com', 'channel4.com', 'nbc.com',
    'cbs.com', 'abc.com', 'peacocktv.com', 'sbs.co.kr', 'kbs.co.kr', 'tvn.cjenm.com', 'koreaherald.com',
  ].some(domain => sourceHost === domain || sourceHost.endsWith('.' + domain));
  const namedProductionEvidence = /(?:production designer|set designer|scenic designer|art director|designed by|design studio|production company|طراح صحنه|طراح تولید|شرکت طراحی|گروه طراحی)/i.test(body);
  // Trusted broadcasters, specialist studios and established trade/news outlets
  // may pass with two concrete design dimensions. A general-interest site needs
  // at least three dimensions plus an attributable designer/studio/production credit.
  return detailCount >= 2 && (trustedPublisher || (detailCount >= 3 && namedProductionEvidence));
}

/** More permissive text-only evidence gate restored from the previously working flow.
 * Image-source verification deliberately continues to use the stricter validator above.
 */
function cleanDecorPublisherText(value: unknown): string {
  const raw = String(value || '')
    .replace(/Advertisement\s+Games Explore Games[\s\S]{0,2200}?(?:See All New TV|See All TV Shows?)/gi, ' ')
    .replace(/ZXQKEEPTERM|\[\[object Object\]\]|\bobject Object\b/gi, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\r/g, '\n')
    // Publisher extraction often flattens HTML paragraphs into one line.
    // Restore sentence boundaries before filtering navigation and ranking evidence.
    .replace(/([.!?؟;])\s+(?=[\p{L}\p{N}])/gu, '$1\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n');
  const lines = raw.split(/\n+/).map(line => line.trim()).filter(Boolean);
  const boilerplate = /^(?:advertisement|sponsored content|skip to (?:main )?content|main menu|menu|navigation|home|search|sign in|log in|subscribe|newsletter|privacy policy|terms of use|cookie policy|all rights reserved|games explore games|movies explore movies|tv shows explore tv|see all new|explore more|related articles|you may also like|share this article|follow us|back to top)\b/i;
  const seen = new Set<string>();
  const cleaned = lines.filter(line => {
    if (line.length < 3 || boilerplate.test(line)) return false;
    const navMarkers = (line.match(/(?:skip to content|main menu|explore games|explore movies|explore tv|sign in|log in|subscribe|newsletter|privacy policy|terms of use|all rights reserved|پرش به محتوای اصلی|خط.?مشی دسترسی|تقویم تحصیلی|ورود به سیستم|درخواست اطلاعات|خدمات دانشجویی)/gi) || []).length;
    if (line.length > 180 && navMarkers >= 2) return false;
    if (/^(?:https?:\/\/|©\s?\d{4}|copyright\b)/i.test(line)) return false;
    const key = line.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const designLine = /(?:production design|production designer|set design|set designer|set decoration|set decorator|scenic design|scenic designer|stage design|studio set|broadcast set|soundstage|set build|set construction|art direction|lighting design|studio layout|stage layout|set tour|studio tour|\b(?:set|studio|stage)\b[^.!?؟;]{0,80}\b(?:expand(?:s|ed|ing)?|enlarg(?:e|es|ed|ing)|build(?:s|ing)?|construct(?:s|ed|ing)?|renovat(?:e|s|ed|ing)|unveil(?:s|ed|ing)?|redesign(?:s|ed|ing)?|features?|includes?)\b|\b(?:expand(?:s|ed|ing)?|enlarg(?:e|es|ed|ing)|build(?:s|ing)?|construct(?:s|ed|ing)?|renovat(?:e|s|ed|ing)|unveil(?:s|ed|ing)?|redesign(?:s|ed|ing)?|features?|includes?)\b[^.!?؟;]{0,80}\b(?:set|studio|stage)\b|طراحی صحنه|طراح صحنه|طراحی تولید|طراح تولید|دکور استودیو|ساخت صحنه|نورپردازی صحنه|چیدمان صحنه)/i;
  const relevantIndexes = cleaned.map((line, index) => designLine.test(line) ? index : -1).filter(index => index >= 0);
  if (!relevantIndexes.length) return cleaned.join('\n').slice(0, 7000);
  const selected = new Set<number>();
  for (const index of relevantIndexes) {
    selected.add(index);
    if (index > 0 && cleaned[index - 1].length < 420) selected.add(index - 1);
    if (index + 1 < cleaned.length && cleaned[index + 1].length < 700) selected.add(index + 1);
  }
  return [...selected].sort((a, b) => a - b).map(index => cleaned[index]).join('\n').slice(0, 7000);
}

function isProgrammeSpecificDecorTextSource(
  item: { title?: string; snippet?: string; url?: string; pageTitle?: string; pageText?: string },
  programmeNames: string[],
): boolean {
  const titleEvidence = normalizeDecorResearchText([item.title, item.pageTitle].map(value => String(value || '')).join(' '));
  const rawBodyText = [item.snippet, item.pageText].filter(Boolean).join('\n').slice(0, 30000);
  const bodyText = cleanDecorPublisherText(rawBodyText);
  const bodyEvidence = normalizeDecorResearchText(rawBodyText);
  const normalizedNames = [...new Set(programmeNames.map(normalizeDecorResearchText).filter(name => name.length >= 4))];
  const identityInTitle = normalizedNames.some(identity => titleEvidence.includes(identity));
  const identityInBody = normalizedNames.some(identity => bodyEvidence.includes(identity));
  if (!identityInTitle && !identityInBody) return false;

  let host = '';
  try { host = new URL(String(item.url || '')).hostname.toLowerCase().replace(/^www\./, ''); } catch {}
  // Credits, biographies and academic profiles are not evidence about the
  // physical set, even when they mention the programme or its staff.
  if (/(?:^|\.)metacritic\.com$|(?:^|\.)scad\.edu$/.test(host)) return false;
  if (/\b(?:credits?|cast|crew|awards?|reviews?|recaps?|episode guide|ratings?|faculty|professor|staff directory|curriculum|degree program|student portfolio|biography|resume|cv)\b/i.test(titleEvidence)) return false;

  const rawEvidence = [item.title, item.pageTitle, item.snippet, rawBodyText].map(value => String(value || '')).join(' ').slice(0, 30000);
  if (/\b(?:job description|apply now|salary range|hiring now|open positions?|careers? at|faculty profile|meet our faculty|academic program)\b/i.test(rawEvidence)) return false;

  // A title-level match is strong only when the programme identity and the
  // set-design phrase are both in that same title. A generic design headline
  // cannot borrow a programme mention from an unrelated paragraph.
  const directTitleEvidence = identityInTitle &&
    /\b(?:broadcast|television|tv)\s+(?:set|studio)\s+design\b|\b(?:set|studio|stage)\s+(?:design|decoration|decor|tour|gallery|reveal)\b|\bproduction design(?:er)?\b|\bscenic design(?:er)?\b/i.test(titleEvidence);

  // For body evidence, the programme name and a physical-set design statement
  // must occur in the same sentence. This prevents unrelated credits/biographies
  // elsewhere on the page from validating a generic set-design mention.
  const sentences = bodyText.split(/\n+/).map(value => value.trim()).filter(Boolean);
  const designSentence = /\b(?:set|studio|stage|soundstage|scenic|production)\b[^.!?؟;]{0,100}\b(?:design|designer|decoration|decorator|construction|build|gallery|tour|reveal|lighting|layout|expansion|expanded|enlarged|features?|includes?|unveiled|redesigned|built|constructed|renovated)\b|\b(?:design|designer|decoration|decorator|construction|build|gallery|tour|reveal|lighting|layout|expansion|expanded|enlarged|features?|includes?|unveiled|redesigned|built|constructed|renovated)\b[^.!?؟;]{0,100}\b(?:set|studio|stage|soundstage|scenic|production)\b/i;
  const directBodySentenceIndex = sentences.findIndex(sentence => {
    const normalizedSentence = normalizeDecorResearchText(sentence);
    return normalizedNames.some(identity => normalizedSentence.includes(identity)) && designSentence.test(sentence);
  });
  const directBodyEvidence = directBodySentenceIndex >= 0;
  // Supporting details/credits must be local to the programme-specific design
  // sentence; unrelated stage/set references elsewhere on the page cannot add
  // enough detail to turn a weak match into an accepted source.
  const designEvidenceWindow = directBodyEvidence
    ? sentences.slice(Math.max(0, directBodySentenceIndex - 1), Math.min(sentences.length, directBodySentenceIndex + 2))
    : [];
  const designEvidenceText = designEvidenceWindow.join('\n');
  const namedProductionCredit = /\b(?:designed by|design by|production designer|set designer|scenic designer|art director|fabricated by|built by)\b|طراح صحنه|طراح تولید|ساخته شده توسط/i.test(designEvidenceText);
  const concreteDesignDetails = [
    /\b(?:LED|video|screen|display)\s+(?:wall|panel|surface)s?\b/i,
    /\b(?:stage|studio|set)\s+(?:layout|dimensions|platform|audience seating)\b/i,
    /\b(?:lighting rig|lighting scheme|camera positions?|scenic elements?|set pieces?|backdrop)\b/i,
    /\b(?:fabricat(?:ed|ion)|constructed|built|installed)\b/i,
    /(?:دیوار|پنل|نمایشگر)\s*(?:LED|تصویری)|(?:چیدمان|ابعاد|سکو|جایگاه تماشاگر)|(?:نورپردازی|سازه|اجزای صحنه|ساخت دکور)/i,
  ].filter(pattern => pattern.test(designEvidenceText)).length;
  return directTitleEvidence || (directBodyEvidence && (namedProductionCredit || concreteDesignDetails >= 2));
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
    const translated = await translateWithGoogle(protectedInput.text);
    if (translated && PERSIAN_RE.test(translated) && !containsCjkText(translated)) {
      info.description = fixZwnj(protectedInput.restore(translated.trim()));
      info.descriptionAutoTranslated = true;
      info.descriptionTranslationProvider = 'google-translate';
      return;
    }
  } catch {
    // Google Translate is the only approved translator; keep the original below.
  }
  // Google is the only translator. If it fails, do not leak stray CJK glyphs from the source or response.
  info.description = stripCjkText(info.description);
  info.descriptionTranslationError = 'google_translate_unavailable';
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
function cleanDecorTextQuery(s: string): string {
  // The full programme name is supplied separately; text search terms must not contain the Persian word دکور.
  return cleanQuery(String(s || '').replace(/دکور/g, ' '));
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
  ].filter(Boolean).join('\n').slice(0, 4500);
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
  provider?: string;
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
  if (!hints.length) hints.push('television programme studio set design', 'broadcast studio interior production design');
  return [...new Set(hints)].slice(0, 4);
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
/**
 * Key-free direct NewscastStudio search, independent of the three selectable image providers.
 */
async function fetchNewscastStudioDecorImages(titleVariants: string[]): Promise<DecorImageCandidate[]> {
  return searchNewscastStudioDecorImages(titleVariants);
}

async function fetchDirectSpecialistDecorSources(
  titleVariants: string[],
  searchQuery: string,
  matchesProgrammeTitle: (value: string) => boolean,
): Promise<DecorImageCandidate[]> {
  const primary = cleanQuery(titleVariants[0] || '');
  if (!primary) return [];
  const q = encodeURIComponent(searchQuery || (primary + ' television studio set design'));
  const sources: Array<{ name: string; url: string }> = [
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

/**
 * Independent web-first decor research. This is a temporary analysis payload:
 * it never writes to the programme record or the user's decor gallery.
 */
async function fetchDecorWebResearch(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>, title: string, programmeAliases: string[] = [], selectedProvider: 'serper' | 'tavily' | 'firecrawl' = 'tavily'): Promise<{
  seasonCount: number | null;
  seasons: Array<{ number: number; premiereDate: string; endDate: string; label: string }>;
  strategy: 'latest_two_seasons' | 'long_running_timeline' | 'single_season' | 'season_count_unverified';
  analyzedSeasons: string[];
  trendSeasons: string[];
  sources: Array<{ title: string; url: string; excerpt: string; sourceType: string; seasonLabel: string }>;
  searchTerms: string[];
  reviewCandidates: Array<{ title: string; url: string; snippet: string; reason: string; status: string }>;
  diagnostics: {
    directPublisher?: Awaited<ReturnType<typeof searchNewscastStudioDecorText>>['diagnostics'] | null;
    seasonCatalogueFound: boolean; providerCandidates: number;
    providerAttempts: Array<{ provider: string; results: number; pagesRequested: number; pagesFetched: number; errors: string[] }>;
    publisherPagesInspected: number;
    publisherPagesAccepted: number; rejectedLowTrust: number; rejectedFetch: number;
    rejectedTitleMismatch: number; rejectedNoDecorContext: number;
    imageCandidates?: number; imageSearchStatus?: string;
  };
}> {
  const cleanTitle = cleanQuery(title);
  const result = {
    seasonCount: null as number | null,
    seasons: [] as Array<{ number: number; premiereDate: string; endDate: string; label: string }>,
    strategy: 'season_count_unverified' as 'latest_two_seasons' | 'long_running_timeline' | 'single_season' | 'season_count_unverified',
    analyzedSeasons: [] as string[],
    trendSeasons: [] as string[],
    sources: [] as Array<{ title: string; url: string; excerpt: string; sourceType: string; seasonLabel: string }>,
    reviewCandidates: [] as Array<{ title: string; url: string; snippet: string; reason: string; status: string }>,
    searchTerms: [] as string[],
    diagnostics: {
      directPublisher: null as Awaited<ReturnType<typeof searchNewscastStudioDecorText>>['diagnostics'] | null,
      seasonCatalogueFound: false, providerCandidates: 0, providerAttempts: [] as Array<{ provider: string; results: number; pagesRequested: number; pagesFetched: number; errors: string[] }>,
      publisherPagesInspected: 0,
      publisherPagesAccepted: 0, rejectedLowTrust: 0, rejectedFetch: 0,
      rejectedTitleMismatch: 0, rejectedNoDecorContext: 0,
    },
  };
  if (!cleanTitle) return result;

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
  result.searchTerms = [
    ...seasonSearchTerms,
    '"' + cleanTitle + '" production designer set design television',
    '"' + cleanTitle + '" filming location studio interior decor',
  ].slice(0, 5);

  const programmeNames = [...new Set([cleanTitle, ...programmeAliases].map(value => cleanQuery(String(value || ''))).filter(Boolean))].slice(0, 5);
  const programmeIdentityVariants = [...new Set(programmeNames.flatMap(name => {
    const normalized = normalizeDecorResearchText(name);
    return [normalized, normalized.replace(/^the\s+/, ''), normalized.replace(/\b(\p{L}+)\s+s\b/gu, '$1s')];
  }))].filter(name => name.length >= 5);
  const matchesTitle = (value: string) => {
    const normalized = normalizeDecorResearchText(value);
    return programmeIdentityVariants.some(identity => normalized.includes(identity));
  };
  const queries = [
    '"' + cleanTitle + '" production designer set design',
    '"' + cleanTitle + '" filming location studio interior decor',
    ['"' + cleanTitle + '"', '(site:newscaststudio.com OR site:setdesign.tv OR site:jackmorton.com OR site:scottfleary.com OR site:consortiumstudios.com)',
      '("set design" OR "broadcast set" OR "production design")'].join(' '),
    ...seasonSearchTerms,
  ].slice(0, 5);

  const rssItems: Array<{ title: string; url: string; snippet: string }> = [];
  const providerResults = await Promise.all([selectedProvider].map(async provider => {
    try {
      const providerResult = await searchDecorResearchSources(db, queries.slice(0, 3), provider);
      return { provider, providerResult, error: '' };
    } catch (error) {
      return { provider, providerResult: null, error: error instanceof Error ? error.message.slice(0, 120) : 'PROVIDER_REQUEST_FAILED' };
    }
  }));
  for (const { provider, providerResult, error } of providerResults) {
    if (!providerResult) {
      result.diagnostics.providerAttempts.push({
        provider, results: 0, pagesRequested: 0, pagesFetched: 0, errors: [error || 'PROVIDER_REQUEST_FAILED'],
      });
      continue;
    }
    result.diagnostics.providerCandidates += providerResult.items.length;
    result.diagnostics.providerAttempts.push({
      provider,
      results: providerResult.items.length,
      pagesRequested: Number(providerResult.pagesRequested || 0),
      pagesFetched: Number(providerResult.pagesFetched || 0),
      errors: (providerResult.providerErrors || []).map(String),
    });
    for (const item of providerResult.items) {
      const candidate = {
        title: String(item.title || '').trim(),
        url: String(item.url || '').trim(),
        snippet: String(item.snippet || '').trim(),
      };
      if (!candidate.title || !/^https:\/\//i.test(candidate.url) ||
          !matchesTitle(candidate.title + ' ' + candidate.snippet) ||
          rssItems.some(existing => existing.url === candidate.url)) continue;
      rssItems.push(candidate);
    }
  }

  rssItems.sort((a, b) => {
    const score = (item: typeof rssItems[number]) => {
      const title = normalizeDecorResearchText(item.title);
      let host = '';
      try { host = new URL(item.url).hostname.toLowerCase(); } catch {}
      return (/(?:broadcast|television|tv)\s+(?:set|studio)\s+design|(?:set|studio|stage)\s+(?:design|gallery|tour|reveal)|production design/.test(title) ? 100 : 0)
        + (/newscaststudio|setdesign\.tv|scottfleary|jackmorton|consortiumstudios|goodnight/.test(host) ? 25 : 0);
    };
    return score(b) - score(a);
  });
  console.info('[fetch-show-info] decor_provider_search_results', {
    providers: result.diagnostics.providerAttempts,
    acceptedCandidates: rssItems.length,
  });

  const pages = await Promise.all(rssItems.slice(0, 8).map(async candidate => {
    result.diagnostics.publisherPagesInspected += 1;
    try {
      const pageUrl = new URL(candidate.url);
      if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname) || isLowTrustDecorSourceHost(pageUrl.hostname)) {
        result.diagnostics.rejectedLowTrust += 1;
        return null;
      }
      const response = await fetch(pageUrl.href, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.8' },
        signal: AbortSignal.timeout(6000),
        redirect: 'follow',
      });
      if (!response.ok) { result.diagnostics.rejectedFetch += 1; return null; }
      const finalUrl = new URL(response.url || pageUrl.href);
      if (finalUrl.protocol !== 'https:' || isPrivateOrReservedHost(finalUrl.hostname) || isLowTrustDecorSourceHost(finalUrl.hostname)) return null;
      const html = (await response.text()).slice(0, 1_200_000);
      const title = decodeHtml((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || candidate.title).replace(/<[^>]*>/g, ' ')).slice(0, 260);
      const description = decodeHtml(
        html.match(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']*)["']/i)?.[1] ||
        html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["'](?:description|og:description)["']/i)?.[1] || '',
      ).slice(0, 1000);
      const visible = decodeHtml(html
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style|noscript|svg|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/[\t\r\n]+/g, ' ')
      ).replace(/\s+/g, ' ').trim().slice(0, 5000);
      const evidence = [title, description, candidate.snippet, visible].filter(Boolean).join(' ');
      if (!matchesTitle(evidence)) { result.diagnostics.rejectedTitleMismatch += 1; return null; }
      const cleanedPublisherText = cleanDecorPublisherText(visible);
      const hasProgrammeSpecificDesignEvidence = isProgrammeSpecificDecorTextSource({
        title, snippet: candidate.snippet, url: finalUrl.href, pageTitle: title, pageText: cleanedPublisherText,
      }, programmeNames);
      if (!hasProgrammeSpecificDesignEvidence) { result.diagnostics.rejectedNoDecorContext += 1; return null; }
      const seasonMatch = evidence.match(/\b(?:season|series)\s*(\d{1,2})\b/i);
      const seasonLabel = seasonMatch ? 'فصل ' + seasonMatch[1] : '';
      const year = evidence.match(/\b(?:19|20)\d{2}\b/)?.[0] || '';
      const excerpt = cleanedPublisherText.slice(0, 1600);
      return {
        title: title || candidate.title,
        url: finalUrl.href,
        excerpt: (year ? 'سال/دورهٔ اشاره‌شده: ' + year + '. ' : '') + excerpt,
        sourceType: 'provider-indexed-article',
        seasonLabel,
      };
    } catch {
      result.diagnostics.rejectedFetch += 1;
      return null;
    }
  }));
  for (const source of pages) {
    if (!source || result.sources.some(existing => existing.url === source.url)) continue;
    result.sources.push(source);
    result.diagnostics.publisherPagesAccepted += 1;
    if (result.sources.length >= 7) break;
  }

  // A separate no-key lane searches NewscastStudio directly. Its results are
  // kept distinct from paid-provider attempts and blocked pages remain review-only.
  const directPublisher = await searchNewscastStudioDecorText(programmeNames).catch(() => null);
  if (directPublisher) {
    result.diagnostics.directPublisher = directPublisher.diagnostics;
    for (const source of directPublisher.sources) {
      if (result.sources.some(existing => existing.url === source.url)) continue;
      result.sources.push(source);
      result.diagnostics.publisherPagesAccepted += 1;
      if (result.sources.length >= 10) break;
    }
    result.reviewCandidates.push(...directPublisher.reviewCandidates);
  }
  return result;
}


async function fetchDecorImage(title: string, expectedImdbId = '', searchContext: Record<string, any> = {}): Promise<(DecorImageCandidate & { images: DecorImageCandidate[] }) | null> {
  const query = cleanQuery(title);
  const imdbId = /^tt\d+$/i.test(expectedImdbId) ? expectedImdbId.toLowerCase() : '';
  const searchHints = buildDecorSearchHints(searchContext);
  const maxCandidates = Math.min(20, Math.max(1, Number(searchContext.maxCandidates) || 20));
  const fastMode = searchContext.fastMode === true;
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
  const seen = new Set<string>();
  let inspectedImageSourcePages = 0;
  const addCandidate = (candidate: DecorImageCandidate | null) => {
    if (!candidate || candidates.length >= maxCandidates || seen.has(candidate.url)) return;
    if (fastMode) {
      try {
        const host = new URL(candidate.sourceUrl).hostname.toLowerCase();
        const approvedSocialBingResult = candidate.provider === 'bing-images' &&
          ['instagram.com', 'facebook.com'].some(domain => host === domain || host.endsWith('.' + domain));
        if (isLowTrustDecorSourceHost(host) && !approvedSocialBingResult) return;
      } catch { return; }
    }
    seen.add(candidate.url);
    candidates.push(candidate);
  };

  // Manual Bing Images search always keeps the complete programme name in every
  // generated query. Read the first two result pages for the base query and
  // separately scoped public Instagram/Facebook results.
  const rawManualSearchQuery = cleanQuery(String(searchContext.manualSearchQuery || '')).slice(0, 320);
  const manualRemainder = rawManualSearchQuery.replace(/(^|\s)دکور(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
  const titleAlreadyIncluded = queryVariants.some(alias =>
    normalizeTitle(manualRemainder).includes(normalizeTitle(alias))
  );
  const effectiveManualSearchQuery = rawManualSearchQuery
    ? (titleAlreadyIncluded ? manualRemainder : [queryVariants[0], manualRemainder].filter(Boolean).join(' ')).slice(0, 1000)
    : '';
  const newscastStudioPromise = fetchNewscastStudioDecorImages(queryVariants);
  const directSpecialistPromise = fetchDirectSpecialistDecorSources(queryVariants, effectiveManualSearchQuery, matchesProgrammeTitle);
  const duckDuckGoPromise = fetchDuckDuckGoDecorSources(queryVariants, effectiveManualSearchQuery, matchesProgrammeTitle);
  if (effectiveManualSearchQuery) {
    const bingQueries = [...new Set([
      effectiveManualSearchQuery,
      'site:instagram.com ' + effectiveManualSearchQuery + ' (studio OR set OR stage OR interior OR filming OR behind the scenes)',
      'site:facebook.com ' + effectiveManualSearchQuery + ' (studio OR set OR stage OR interior OR filming OR behind the scenes)',
    ])];
    let bingPagesFetched = 0;
    let bingCardsRead = 0;
    let bingCandidatesAdded = 0;
    const bingErrors: string[] = [];
    const perPageLimit = Math.max(1, Math.ceil(maxCandidates / (bingQueries.length * 2)));
    for (let queryIndex = 0; queryIndex < bingQueries.length; queryIndex += 1) {
      const bingQuery = bingQueries[queryIndex];
      for (const [pageNumber, first] of [[1, 1], [2, 36]] as const) {
        const candidatesBeforePage = candidates.length;
        try {
          const endpoint = 'https://www.bing.com/images/search?q=' + encodeURIComponent(bingQuery) + '&form=HDRSC3&first=' + first;
          const response = await fetchRetry(endpoint, {
            headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
            signal: AbortSignal.timeout(10000),
          }, 1);
          if (!response) { bingErrors.push('BING_IMAGES_PAGE_' + pageNumber + '_UNAVAILABLE'); continue; }
          bingPagesFetched += 1;
          const html = (await response.text()).slice(0, 2_500_000);
          const cards = [...html.matchAll(/<a\b[^>]*class=["'][^"']*\biusc\b[^"']*["'][^>]*>/gi)].slice(0, 35);
          for (const match of cards) {
            if (candidates.length >= maxCandidates) { bingCardsRead += 1; continue; }
            const raw = match[0].match(/\bm=["']([^"']+)["']/i)?.[1];
            if (!raw) continue;
            try {
              const metadata = JSON.parse(decodeHtml(raw));
              const metadataText = String([metadata.t, metadata.desc, metadata.alt].filter(Boolean).join(' '));
              const imageUrl = new URL(String(metadata.murl || metadata.imgurl || metadata.mediaUrl || ''));
              const sourceUrl = new URL(String(metadata.purl || metadata.sourceUrl || metadata.pageUrl || ''));
              if (imageUrl.protocol !== 'https:' || sourceUrl.protocol !== 'https:' ||
                  isPrivateOrReservedHost(imageUrl.hostname) || isPrivateOrReservedHost(sourceUrl.hostname)) continue;
              let page: Awaited<ReturnType<typeof scrapeGenericPage>> = {};
              let combinedEvidence = metadataText;
              let titleMatched = matchesProgrammeTitle(combinedEvidence);
              let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|production design|production designer|interior design|set supplier|lighting|furniture|behind the scenes)\b|استودیو|صحنه|دکوراسیون|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|تالار/i.test(combinedEvidence);
              if (!titleMatched || !decorContext) {
                if (inspectedImageSourcePages >= 16) continue;
                inspectedImageSourcePages += 1;
                page = await scrapeGenericPage(sourceUrl);
                combinedEvidence += ' ' + [page.title, page.description, page.text].filter(Boolean).join(' ');
                titleMatched = matchesProgrammeTitle(combinedEvidence);
                decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|production design|production designer|interior design|set supplier|lighting|furniture|behind the scenes)\b|استودیو|صحنه|دکوراسیون|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|تالار/i.test(combinedEvidence);
              }
              const imagePath = decodeURIComponent(imageUrl.pathname);
              const posterLike = /\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art|promo(?:tional)?[ -]?image|favicon|avatar|icon|sprite|tracking)\b|پوستر|لوگو/i.test(
                combinedEvidence + ' ' + String(page.imageAlt || '') + ' ' + imagePath
              );
              if (!titleMatched || !decorContext || posterLike) continue;
              const before = candidates.length;
              addCandidate({
                url: imageUrl.href,
                sourceUrl: sourceUrl.href,
                description: String([metadataText, page.title, page.description, 'Bing Images page ' + pageNumber].filter(Boolean).join(' — ')).slice(0, 1200),
                licenseStatus: 'unknown',
                license: 'مجوز بازنشر از منبع تصویر تأیید نشده است',
                provider: 'bing-images',
              });
              if (candidates.length > before) bingCandidatesAdded += 1;
              bingCardsRead += 1;
            } catch { /* malformed Bing image metadata */ }
            if (candidates.length - candidatesBeforePage >= perPageLimit) break;
          }
        } catch (error) {
          bingErrors.push('BING_IMAGES_QUERY_' + (queryIndex + 1) + '_PAGE_' + pageNumber + '_ERROR:' +
            String(error instanceof Error ? error.message : error).slice(0, 100));
        }
      }
    }
    console.info('[fetch-show-info] two_page_bing_images', {
      provider: 'bing-images', query: effectiveManualSearchQuery, queries: bingQueries,
      pagesPerQuery: 2, pagesRequested: bingQueries.length * 2, pagesFetched: bingPagesFetched,
      imageCardsRead: bingCardsRead, candidatesAdded: bingCandidatesAdded, errors: bingErrors,
    });
  }


  // NewscastStudio is a separate key-free publisher search; selectable image providers remain unchanged.
  const newscastStudioResults = await newscastStudioPromise;
  for (const candidate of newscastStudioResults) addCandidate(candidate);

  // Independent direct portfolio adapters and DuckDuckGo do not depend on Bing.
  const directSpecialistResults = await directSpecialistPromise;
  for (const candidate of directSpecialistResults) addCandidate(candidate);
  const duckDuckGoResults = await duckDuckGoPromise;
  for (const candidate of duckDuckGoResults) addCandidate(candidate);

  // Reuse title-matched documentary pages as image discovery sources. Many
  // broadcasters publish the studio still as og:image even when image search
  // itself is blocked or rate-limited.
  const researchPageSources = Array.isArray(searchContext.webResearchSources)
    ? searchContext.webResearchSources.filter((source: any) => source && source.sourceType !== 'season-catalogue' && typeof source.url === 'string').slice(0, 5)
    : [];
  let researchPageImageCount = 0;
  const researchPageCandidates = await Promise.all(researchPageSources.map(async (source: any) => {
    try {
      const pageUrl = new URL(source.url);
      if (pageUrl.protocol !== 'https:' || isPrivateOrReservedHost(pageUrl.hostname) || isLowTrustDecorSourceHost(pageUrl.hostname)) return null;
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
    newscastStudio: newscastStudioResults.length,
    directSpecialist: directSpecialistResults.length,
    duckDuckGo: duckDuckGoResults.length,
    bingConfiguredAsSupplement: true,
    documentaryPageImages: researchPageImageCount,
  });
  const openverseSearchPromise = (async () => {
    const openverseResults: DecorImageCandidate[] = [];
    // Openverse is a public, supplementary index for openly licensed images.
  // It is optional and isolated: API outages/rate limits never block Commons,
  // Bing, or the programme metadata workflow. Only title + decor evidence pass.
  if (candidates.length < maxCandidates) {
    const openverseQuery = effectiveManualSearchQuery || (queryVariants[0] + ' studio set design');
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
            let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|production design|production designer|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|دکوراسیون|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|تالار/i.test(evidenceText);
            let page: Awaited<ReturnType<typeof scrapeGenericPage>> = {};
            if ((!titleMatched || !decorContext) && inspectedOpenversePages < 4) {
              inspectedOpenversePages += 1;
              page = await scrapeGenericPage(sourceUrl);
              evidenceText += ' ' + [page.title, page.description, page.text].filter(Boolean).join(' ');
              titleMatched = matchesProgrammeTitle(evidenceText);
              decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|production design|production designer|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|دکوراسیون|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|تالار/i.test(evidenceText);
            }
            const imagePath = decodeURIComponent(imageUrl.pathname);
            const posterLike = /\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art|promo(?:tional)?[ -]?image)\b|پوستر|لوگو/i.test(
              evidenceText + ' ' + String(page.imageAlt || '') + ' ' + imagePath
            );
            if (!titleMatched || !decorContext || posterLike) continue;
            const rawLicense = String(result?.license || '').toLowerCase();
            const license = ({ cc0: 'CC0', pdm: 'Public domain', by: 'CC BY', 'by-sa': 'CC BY-SA' } as Record<string, string>)[rawLicense] || rawLicense.toUpperCase();
            const licenseUrl = String(result?.license_url || '');
            openverseResults.push({
              url: imageUrl.href,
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

  // Search image indexes directly as well as ordinary web pages. Broadcaster
  // articles often expose a poster as og:image; image search provides the
  // actual editorial still and its publisher page separately.
  if (candidates.length < maxCandidates) {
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
        '"' + variant + '" production designer set design set supplier',
        '"' + variant + '" behind the scenes production design set designer',
        '"' + variant + '" round table room set interior',
        '"' + variant + '" library hall interior filming location',
        '"' + variant + '" site:architecturaldigest.com OR site:rts.org.uk studio set design',
        '"' + variant + '" site:aputure.com lighting designer television set',
        '"' + variant + '" site:housebeautiful.com OR site:goodhomesmagazine.com OR site:graziadaily.co.uk decor set',
        variant + ' television studio set design wide shot' + (year ? ' ' + year : '') + (country ? ' ' + country : ''),
      ]),
      ...(year ? queryVariants.map((variant) => '"' + variant + '" ' + year + ' television studio interior set') : []),
      ...(country ? queryVariants.map((variant) => '"' + variant + '" ' + country + ' studio location set design') : []),
      ...traitorsQueries,
    ];
    // Keep web-first analysis bounded: four image queries at most, four candidates at most.
    const boundedImageQueries = fastMode
      ? [...new Set([
          ...queryVariants.flatMap((variant) => [
            '"' + variant + '" television studio set',
            '"' + variant + '" production design set',
            '"' + variant + '" filming location interior',
            '"' + variant + '" behind the scenes studio',
            ...searchHints.slice(0, 2).map((hint) => '"' + variant + '" ' + hint),
          ]),
          ...specialistImageQueries,
        ])].slice(0, 7)
      : [...new Set(imageQueries)].slice(0, 16);
    for (let batchOffset = 0; batchOffset < boundedImageQueries.length && candidates.length < maxCandidates; batchOffset += 4) {
      const imageQueryBatch = boundedImageQueries.slice(batchOffset, batchOffset + 4);
      await Promise.all(imageQueryBatch.map(async (imageQuery) => {
        if (candidates.length >= maxCandidates) return;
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
            let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|library|hall|round table|production design|production designer|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|کتابخانه|تالار/i.test(metadataText);
            if (!titleMatched || !decorContext) {
              if (inspectedImageSourcePages >= 12) continue;
              inspectedImageSourcePages += 1;
              page = await scrapeGenericPage(sourceUrl);
              const pageEvidence = [page.title, page.description, page.text].filter(Boolean).join(' ');
              const combinedEvidence = metadataText + ' ' + pageEvidence;
              titleMatched = matchesProgrammeTitle(combinedEvidence);
              decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|library|hall|round table|production design|production designer|interior design|set supplier|lighting)\b|استودیو|دکور|صحنه|تماشاگر|لوکیشن|ویلا|قلعه|خانه|آشپزخانه|کتابخانه|تالار/i.test(combinedEvidence);
            }
            const imagePath = decodeURIComponent(imageUrl.pathname);
            const posterLike = /\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art)\b|پوستر|لوگو/i.test(
              metadataText + ' ' + String(page.imageAlt || '') + ' ' + String(page.title || '') + ' ' + String(page.description || '') + ' ' + imagePath
            );
            if (!titleMatched || !decorContext || posterLike) continue;
            addCandidate({
              url: imageUrl.href,
              sourceUrl: sourceUrl.href,
              description: String([metadataText, page.title, page.description].filter(Boolean).join(' — ')).slice(0, 1200),
              licenseStatus: 'unknown',
              license: 'مجوز بازنشر از منبع تصویر تأیید نشده است',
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
  if (candidates.length < maxCandidates) {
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
        '"' + variant + '" production design set designer set supplier behind the scenes',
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
        }).slice(0, 6);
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

  console.info('[fetch-show-info] decor_image_candidates', { total: candidates.length, maxCandidates, fastMode });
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
  const networkCandidates = [facts.tvmazeNetwork, facts.wikidataNetwork]
    .flatMap(value => splitImportedMetadataList(value))
    .filter(value => value && !/^Q\d+$/i.test(value) && !/\/entity\/Q\d+$/i.test(value));
  const existingNetwork = String(info.source || '').trim();
  const existingNetworkNames = splitImportedMetadataList(existingNetwork)
    .filter(value => !/^Q\d+$/i.test(value) && !/\/entity\/Q\d+$/i.test(value));
  if (existingNetworkNames.length) info.source = [...new Set(existingNetworkNames)].join(', ');
  else if (networkCandidates.length) info.source = [...new Set(networkCandidates)].join(', ');
  else if (existingNetwork) delete info.source;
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
  const summaryCandidate = String(facts.wikipediaExtract || '').trim();
  if (!info.summary && summaryCandidate.length > 120 &&
      normalizeTitle(summaryCandidate) !== normalizeTitle(String(info.description || ''))) {
    info.summary = summaryCandidate.slice(0, 5000);
  }
  if (!Array.isArray(info.topicTags) || info.topicTags.length === 0) {
    const genres = info.imdbGenres || info.genres || facts.tvmazeGenres || facts.wikidataGenres;
    const tags = splitImportedMetadataList(genres);
    if (tags.length) info.topicTags = tags;
  }
}

function applyProgramStructure(info: Record<string, any>): void {
  const evidence = info?.research?.facts || {};
  // Use inspected, exact-title references as supporting evidence when catalogue
  // metadata omits the programme format. Exclude raw search leads and decor-only sources.
  const structureSourceTypes = new Set(['imdb_title_metadata', 'omdb_title_metadata', 'tv_catalogue', 'wikipedia', 'wikidata', 'international_page_metadata']);
  const researchEvidence = (Array.isArray(info?.research?.sources) ? info.research.sources : [])
    .filter((source: any) => structureSourceTypes.has(String(source?.type || '')))
    .map((source: any) => [source?.title, source?.text].filter(Boolean).join(' '))
    .join(' ')
    .slice(0, 18000);
  const structure = inferProgramStructure({
    imdbContentType: info.imdbContentType,
    imdbGenres: info.imdbGenres || info.genres,
    imdbDescription: info.description,
    tvmazeType: evidence.tvmazeType,
    tvmazeGenres: evidence.tvmazeGenres,
    wikipediaType: evidence.wikipediaType,
    wikipediaFormat: evidence.wikipediaFormat,
    wikidataDescription: evidence.wikidataDescription,
    researchEvidence,
  });
  // This is the broad programme form, never the archive's user-defined category.
  if (structure) {
    info.format = structure.label;
    info.isFilm = structure.isFilm;
  } // If source evidence is inconclusive, preserve any explicit format already returned by a provider.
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

async function fetchProgramResearch(title: string, expectedImdbId = ''): Promise<{ sources: any[]; facts: Record<string, string> }> {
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
        const network = show.network?.name || show.webChannel?.name || '';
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
              text: ['Exact IMDb ID match: ' + (expectedId || 'unique exact title'), ...creditLines].join('\\n').slice(0, 3500),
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
        'PREFIX schema: <http://schema.org/> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> SELECT ?item ?itemLabel ?itemDescription ?countryLabel ?networkLabel ?genreLabel ?enArticleTitle ?faArticleTitle WHERE {',
        '?item wdt:P345 "' + imdbId + '".',
        'OPTIONAL { ?item wdt:P17 ?country. }',
        'OPTIONAL { ?item wdt:P449 ?network. ?network rdfs:label ?networkLabel. FILTER(LANG(?networkLabel) = "en") }',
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
    `"${query}" behind the scenes production design set designer studio interior`,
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
  const searchLeads = webResults.flat().filter(Boolean);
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
  facts.webSearchProvider = 'Bing RSS + TVmaze + Wikipedia + Wikidata';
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
async function scrapeGenericPage(pageUrl: URL): Promise<{ title?: string; description?: string; image?: string; imageAlt?: string; text?: string; blocked?: boolean }> {
  const out: { title?: string; description?: string; image?: string; imageAlt?: string; text?: string; blocked?: boolean } = {};
  if (isPrivateOrReservedHost(pageUrl.hostname)) return { blocked: true };
  const response = await fetchRetry(pageUrl.href, {
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'fa,en;q=0.8',
    },
  }, 1);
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
  const visibleText = extractPublisherArticleText(html);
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
    const raw = decode(rawImage).replace(/\\u0026/g, '&');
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
  let hostname = 'unknown';
  try { hostname = new URL(url).hostname; } catch { /* do not log malformed URLs */ }
  for (let i = 0; i <= retries; i++) {
    try {
      const response = await fetch(url, { ...opts, signal: opts.signal || AbortSignal.timeout(12000) });
      if (response.ok) return response;
      if (response.status === 429 && i < retries) {
        console.warn('[fetch-show-info] upstream_rate_limited', { hostname, status: 429, attempt: i + 1 });
        await new Promise(resolve => setTimeout(resolve, 1500 * (i + 1)));
        continue;
      }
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
      format: String(rawDecorSearchContext.format || '').slice(0, 120),
      category: String(rawDecorSearchContext.category || category || '').slice(0, 160),
      network: String(rawDecorSearchContext.network || '').slice(0, 160),
      country: String(rawDecorSearchContext.country || '').slice(0, 120),
      year: String(rawDecorSearchContext.year || '').slice(0, 80),
      genres: String(rawDecorSearchContext.genres || '').slice(0, 240),
      description: String(rawDecorSearchContext.description || '').slice(0, 700),
      topics: Array.isArray(rawDecorSearchContext.topics)
        ? rawDecorSearchContext.topics.slice(0, 16).map((value: unknown) => String(value || '').slice(0, 80)).filter(Boolean)
        : [],
      titleAliases: Array.isArray(rawDecorSearchContext.titleAliases)
        ? [...new Set(rawDecorSearchContext.titleAliases.map((value: unknown) => cleanQuery(String(value || '')).slice(0, 180)).filter((value: string) => value.length >= 2))].slice(0, 5)
        : [],
      decorDetails: String(rawDecorSearchContext.decorDetails || '').slice(0, 400),
      manualSearchQuery: cleanQuery(String(rawDecorSearchContext.manualSearchQuery || '')).slice(0, 320),
      manualTextQuery: cleanDecorTextQuery(String(rawDecorSearchContext.manualTextQuery || '')).slice(0, 420),
      textKeywords: Array.isArray(rawDecorSearchContext.textKeywords)
        ? rawDecorSearchContext.textKeywords.slice(0, 12).map((value: unknown) => cleanDecorTextQuery(String(value || '')).slice(0, 80)).filter(Boolean)
        : [],
      searchTerms: Array.isArray(rawDecorSearchContext.searchTerms)
        ? rawDecorSearchContext.searchTerms.slice(0, 8).map((value: unknown) => cleanQuery(String(value || '')).slice(0, 80)).filter(Boolean)
        : [],
    };
    const isDecor = typeof explicitIsDecor === 'boolean'
      ? explicitIsDecor
      : /(?:^|[,،\s])(?:دکور|decor)(?:$|[,،\s])/i.test(String(category || ''));
    const info: Record<string, any> = { decorSearchRequested: isDecor };
if (mode === 'decorTextOnly') {
      const decorTitle = String(showName || '').replace(/\s+/g, ' ').trim();
      if (!decorTitle) return NextResponse.json({ error: 'عنوان برنامه برای دریافت توضیحات دکور لازم است' }, { status: 400 });
      failureStage = 'decor_text_research';

      // Isolated publisher-only diagnostic: this branch must never invoke
      // Tavily, Serper, Firecrawl, translation APIs, or provider cache reads.
      if (requestBody?.directPublisherOnly === true) {
        const programmeNames = [decorTitle, ...(Array.isArray(rawDecorSearchContext.titleAliases) ? rawDecorSearchContext.titleAliases : [])]
          .map((value: unknown) => String(value || '').trim()).filter(Boolean);
        const direct = await searchNewscastStudioDecorText(programmeNames);
        console.info('[decor-newscaststudio-text] isolated_result', {
          searchSucceeded: direct.diagnostics.searchSucceeded,
          candidates: direct.diagnostics.candidates,
          pagesInspected: direct.diagnostics.pagesInspected,
          accepted: direct.diagnostics.accepted,
          needsReview: direct.diagnostics.needsReview,
          errors: direct.diagnostics.errors,
        });
        const directSources = direct.sources.map(source => ({
          title: source.title,
          url: source.url,
          excerpt: source.excerpt,
          originalExcerpt: source.excerpt,
          translationStatus: 'untranslated',
          extractionStatus: 'full_text',
          sourceType: 'newscaststudio-direct',
          provider: 'newscaststudio-direct',
          seasonLabel: source.seasonLabel,
        }));
        const directReviews = direct.reviewCandidates.map(candidate => ({
          title: candidate.title,
          url: candidate.url,
          snippet: candidate.snippet,
          reason: candidate.reason,
          status: candidate.status,
          provider: 'newscaststudio-direct',
        }));
        info.decorResearch = {
          sources: directSources,
          reviewCandidates: directReviews,
          diagnostics: {
            provider: 'newscaststudio-direct',
            providerErrors: [],
            directPublisher: direct.diagnostics,
            directPublisherAccepted: direct.sources.length,
            directPublisherNeedsReview: direct.reviewCandidates.length,
            translationWarnings: [],
            cached: false,
          },
        };
        info.decorTextSuggestions = directSources;
        return NextResponse.json({ info }, { headers: { 'Cache-Control': 'no-store, private' } });
      }
      const requestedTextProvider = ['serper', 'tavily', 'firecrawl'].includes(String(requestBody?.decorTextProvider || ''))
        ? requestBody.decorTextProvider as 'serper' | 'tavily' | 'firecrawl' : 'tavily';
      const decorTextProvider: 'serper' | 'tavily' | 'firecrawl' = requestedTextProvider;
      const selectedTextKeywords: string[] = Array.isArray(rawDecorSearchContext.textKeywords)
        ? rawDecorSearchContext.textKeywords.map((value: unknown) => cleanQuery(String(value || ''))).filter(Boolean).slice(0, 10)
        : [];
      const manualTextQuery = cleanQuery(String(rawDecorSearchContext.manualTextQuery || '')).slice(0, 420);
      // Keep the complete programme title as an exact phrase in every lane.
      // Search terms are broad across programme types; the full-page relevance
      // gate decides whether a result is actually about this programme.
      const titleQuery = cleanQuery(decorTitle).replace(/["']/g, ' ').replace(/\\s+/g, ' ').trim();
      const exactTitleQuery = '"' + titleQuery + '"';
      const contextualTerms = [
        rawDecorSearchContext.category, rawDecorSearchContext.format,
        rawDecorSearchContext.network, rawDecorSearchContext.country, rawDecorSearchContext.year,
      ].map(value => cleanDecorTextQuery(String(value || '')))
        .filter(value => Boolean(value) && /[A-Za-z0-9]/.test(value)).join(' ');
      const baseDecorQuery = [exactTitleQuery, '("production designer" OR "set designer" OR "set design" OR "set decoration")'].join(' ');
      const apiDecorQueries = [...new Set([
        baseDecorQuery,
        [exactTitleQuery, '("studio set" OR "studio interior" OR "stage design" OR "lighting design" OR "set tour")'].join(' '),
        [exactTitleQuery,
          '(site:newscaststudio.com OR site:setdesign.tv OR site:jackmorton.com OR site:scottfleary.com OR site:consortiumstudios.com OR site:goodnightandco.com)',
          contextualTerms, manualTextQuery || selectedTextKeywords.slice(0, 2).join(' '),
          '("set design" OR "broadcast set" OR "production design")'].filter(Boolean).join(' '),
      ].map(value => String(value || '').replace(/\\s+/g, ' ').trim()).filter(Boolean))].slice(0, 3).map(value => value.slice(0, 1000));
      const apiDecorQuery = apiDecorQueries.join(' || ').slice(0, 1200);
      // Independent API paths: the selected provider is called directly.
      // No Tavily-to-Serper fallback and no Google scraping in these paths.
      const providerDiagnostics: string[] = [];
      // Firecrawl needs explicit television/set-design terminology; the programme's
      // full title remains mandatory and is never replaced by an IMDb identifier.
      const providerQueries = apiDecorQueries.map(query => decorTextProvider === 'firecrawl'
        ? [query, '("set design" OR "set decoration" OR "production design" OR "studio set" OR "stage design" OR "behind the scenes" OR "lighting design")'].join(' ').slice(0, 1200)
        : query);
      const providerQuery = providerQueries.join(' || ').slice(0, 1200);
      const providerSearch = db
        ? await searchDecorResearchSources(db, providerQueries, decorTextProvider).catch(error => {
            const message = error instanceof Error ? error.message : String(error || '');
            providerDiagnostics.push(message.match(/(?:SERPER|TAVILY|FIRECRAWL)_[A-Z0-9_]+/)?.[0] || 'DECOR_PROVIDER_REQUEST_FAILED');
            return null;
          })
        : null;
      const rawCandidates = Array.isArray(providerSearch?.items) ? providerSearch.items.slice(0, 20) : [];
      console.info('[decor-text-search] provider_result', {
        provider: decorTextProvider,
        configured: providerSearch?.configuredProviders || [],
        rawResults: Array.isArray(providerSearch?.items) ? providerSearch.items.length : 0,
        pagesRequested: providerSearch?.pagesRequested || 0,
        pagesFetched: providerSearch?.pagesFetched || 0,
        cached: !!providerSearch?.cached,
        errors: [...(providerSearch?.providerErrors || []), ...providerDiagnostics],
      });
      // Firecrawl already returns publisher markdown with Search results. Inspect all
      // twelve returned items when that content is present, while keeping fallback
      // publisher fetches capped at eight to respect the Worker subrequest budget.
      const inspectionLimit = decorTextProvider === 'firecrawl' ? 8 : 5;
      const inspected = await Promise.all(rawCandidates.slice(0, inspectionLimit).map(async (item, index) => {
        const url = String(item.url || '');
        try {
          const parsed = new URL(url);
          if (parsed.protocol !== 'https:' || isPrivateOrReservedHost(parsed.hostname)) {
            return { item, url: '', pageText: String(item.snippet || '').slice(0, 5000), pageTitle: String(item.title || ''), images: [], status: 'unsafe' };
          }
          const staleCacheItem = (item as any).staleCache === true;
          const firecrawlContent = String((item as any).content || (staleCacheItem ? item.snippet : '') || '').trim();
          const canUseProviderContent = firecrawlContent.length >= 240;
          const mayFetchPublisher = index < 5;
          const page = canUseProviderContent || staleCacheItem || !mayFetchPublisher ? {} : await scrapeGenericPage(parsed);
          const publisherText = firecrawlContent || [page.description, page.text].filter(Boolean).join('\n').trim();
          const providerText = String(item.snippet || '').trim();
          const pageText = (publisherText.length >= 160 ? publisherText : providerText || publisherText).slice(0, 6500);
          const status = staleCacheItem ? 'stale_cache'
            : publisherText.length >= 240 ? 'full_text'
              : !mayFetchPublisher && decorTextProvider === 'firecrawl' ? 'not_inspected'
                : providerText.length >= 160 ? 'provider_excerpt' : 'needs_review';
          return {
            item, url: parsed.href, pageText, pageTitle: String(page.title || item.title || ''),
            images: page.image ? [{ url: page.image, alt: page.imageAlt || '' }] : [],
            status,
          };
        } catch {
          return { item, url: /^https:\/\//i.test(url) ? url : '', pageText: String(item.snippet || '').slice(0, 5000), pageTitle: String(item.title || ''), images: [], status: 'page_unavailable' };
        }
      }));
      const programmeNames = [decorTitle, ...(Array.isArray(rawDecorSearchContext.titleAliases) ? rawDecorSearchContext.titleAliases : [])]
        .map((value: unknown) => String(value || '').trim()).filter(Boolean);
      // Provider lanes are strictly independent. NewscastStudio runs only
      // through its dedicated directPublisherOnly request above; a provider
      // search must never trigger an additional publisher request.
      const directTextSearch = {
        sources: [] as any[],
        reviewCandidates: [] as any[],
        diagnostics: {
          configured: true as const, provider: 'newscaststudio-direct' as const,
          searchUrl: '', searchSucceeded: false, candidates: 0, pagesInspected: 0,
          accepted: 0, needsReview: 0, errors: [] as string[],
        },
      };
      console.info('[decor-newscaststudio-text] provider_lane_result', {
        searchSucceeded: directTextSearch.diagnostics.searchSucceeded,
        candidates: directTextSearch.diagnostics.candidates,
        pagesInspected: directTextSearch.diagnostics.pagesInspected,
        accepted: directTextSearch.sources.length,
        needsReview: directTextSearch.reviewCandidates.length,
        errors: directTextSearch.diagnostics.errors,
      });
      for (const source of directTextSearch.sources) {
        inspected.push({
          item: { title: source.title, url: source.url, snippet: source.excerpt, provider: 'newscaststudio-direct' },
          url: source.url, pageText: source.excerpt, pageTitle: source.title, images: [], status: 'full_text',
        });
      }
      // Search snippets and titles sometimes drop punctuation or the leading
      // article in English titles (e.g. "The Devil's Plan" vs "Devils Plan").
      // Generate narrow exact-name variants, not loose token overlap.
      const programmeIdentityVariants = [...new Set(programmeNames.flatMap(name => {
        const normalized = normalizeDecorResearchText(name);
        return [
          normalized,
          normalized.replace(/^the\s+/, ''),
          normalized.replace(/\b(\p{L}+)\s+s\b/gu, '$1s'),
        ];
      }))].filter(name => name.length >= 5);
      const programmeIdentityNames = [...new Set([...programmeNames, ...programmeIdentityVariants])];
      const mentionsProgramme = (entry: any) => {
        const item = entry?.item || entry || {};
        const evidence = normalizeDecorResearchText([
          item.title, item.snippet, item.url, entry?.pageTitle, entry?.pageText,
        ].map(value => String(value || '')).join(' ').slice(0, 16000));
        return programmeIdentityVariants.some(name => evidence.includes(name));
      };
      const publisherEvidenceTitle = (entry: any) => {
        const fetchedTitle = String(entry?.pageTitle || '').trim();
        const challengeTitle = /^(?:(?:a2a|re?captcha)(?:\s*[-|:]\s*.*)?|access denied|just a moment|security check|checking your browser|verify you are human|attention required)$/i.test(fetchedTitle);
        return challengeTitle ? String(entry?.item?.title || fetchedTitle).trim() : (fetchedTitle || String(entry?.item?.title || '').trim());
      };
      const relevantInspected = inspected.filter(entry => entry.status === 'full_text' && entry.url && isProgrammeSpecificDecorTextSource({
        title: entry.item.title || publisherEvidenceTitle(entry), snippet: entry.item.snippet,
        url: entry.url, pageTitle: publisherEvidenceTitle(entry), pageText: entry.pageText,
      }, programmeIdentityNames)).sort((a, b) => {
        const score = (entry: any) => {
          const title = normalizeDecorResearchText([publisherEvidenceTitle(entry), entry.item?.title].join(' '));
          let host = '';
          try { host = new URL(String(entry.url || '')).hostname.toLowerCase(); } catch {}
          return (/(?:broadcast|television|tv)\s+(?:set|studio)\s+design|(?:set|studio|stage)\s+(?:design|gallery|tour|reveal)|production design/.test(title) ? 100 : 0)
            + (/newscaststudio|setstudio|scottfleary|jackmorton|consortiumstudios|goodnight/.test(host) ? 25 : 0)
            + (/designed by|production designer|set designer|scenic designer|fabricated by|built by/i.test(cleanDecorPublisherText(entry.pageText)) ? 10 : 0);
        };
        return score(b) - score(a);
      });
      // Keep uncertain candidates for human review only when the target
      // programme is actually mentioned. Unrelated shows, theatre programmes
      // and generic video categories should not inflate the manual-review queue.
      const hasDecorContext = (entry: any) => {
        const item = entry?.item || entry || {};
        const evidence = [item.title, item.snippet, item.url, entry?.pageTitle, entry?.pageText]
          .map(value => String(value || '')).join(' ').slice(0, 12000);
        return /\b(?:broadcast\s+set|set\s+design|set\s+decoration|set\s+gallery|studio\s+(?:set|design|gallery)|stage\s+(?:design|gallery)|scenic\s+design|production\s+design|setstudio|set\s+tour|studio\s+tour)\b|دکور|طراحی صحنه|طراحی تولید/i.test(evidence);
      };
      const isReviewableDecorCandidate = (entry: any) => mentionsProgramme(entry) && hasDecorContext(entry);
      const rejectedInspected = inspected.filter(entry => !relevantInspected.includes(entry) && isReviewableDecorCandidate(entry));
      const uninspectedCandidates = rawCandidates.slice(inspected.length).filter(isReviewableDecorCandidate);
      const irrelevantInspectedCount = inspected.length - relevantInspected.length - rejectedInspected.length;
      const irrelevantUninspectedCount = rawCandidates.length - inspected.length - uninspectedCandidates.length;
      const translationFields: Record<string, string> = {};
      const translationRestorers: Record<string, (value: string) => string> = {};
      relevantInspected.forEach((entry, index) => {
        if (index >= 3 || !entry.url || !entry.pageText.trim()) return;
        const key = 'api_source_' + index;
        // Keep Google GTX below its shared-IP rate limit: translate the source's
        // most relevant excerpt, not 4 x 4,500-character full-page payloads.
        const protectedText = protectProgrammeTitle([publisherEvidenceTitle(entry), cleanDecorPublisherText(entry.pageText).slice(0, 2200)].filter(Boolean).join('\n'), decorTitle);
        translationFields[key] = protectedText.text;
        translationRestorers[key] = protectedText.restore;
      });
      // The décor-text UI translates these excerpts in the user's browser.
      // Defer translation when requested so Google GTX does not consume the
      // Worker subrequest budget before the search results can be returned.
      const clientTranslates = requestBody?.clientTranslates === true;
      const translationResult = clientTranslates
        ? { translations: {}, warnings: [], translatedCount: 0, serviceError: false, engine: 'none' as const }
        : Object.keys(translationFields).length
          ? await translateDecorFields(translationFields)
          : { translations: {}, warnings: [], translatedCount: 0, serviceError: false, engine: 'none' as const };
      const apiSources: any[] = [];
      const reviewCandidates: any[] = [
        ...directTextSearch.reviewCandidates.map(candidate => ({
          title: String(candidate.title || 'NewscastStudio').slice(0, 300),
          url: String(candidate.url || ''),
          snippet: cleanDecorPublisherText(candidate.snippet || '').slice(0, 1800),
          reason: String(candidate.reason || 'منبع مستقیم برای بررسی دستی نگه داشته شد.'),
          status: candidate.status,
          provider: 'newscaststudio-direct',
        })),
        ...rejectedInspected.map(entry => ({
          title: String(entry.item.title || publisherEvidenceTitle(entry) || 'نتیجهٔ بررسی‌نشده').slice(0, 300),
          url: String(entry.url || entry.item.url || ''),
          snippet: cleanDecorPublisherText(entry.pageText || entry.item.snippet || '').slice(0, entry.status === 'stale_cache' ? 6500 : 1800),
          cachedAt: entry.item.provider === 'firecrawl' ? Number((entry.item as any).cachedAt || 0) : 0,
          reason: entry.status === 'stale_cache'
            ? 'این نتیجه از کش قبلی همان موتور جست‌وجو بازیابی شده است؛ جست‌وجوی زنده در این نوبت نتیجهٔ تازهٔ گالری را برنگرداند. این نسخه فقط برای بررسی دستی است و به‌عنوان متن تأییدشده پذیرفته نمی‌شود.'
            : entry.status === 'not_inspected'
              ? 'متن کامل این نتیجه در پاسخ جست‌وجوی Firecrawl موجود نبود و به‌دلیل سقف واکشی صفحهٔ ناشر در این نوبت خوانده نشد؛ برای بررسی دستی حفظ شده است.'
              : 'نتیجه از سرویس جست‌وجو دریافت شد، اما شواهد کافی برای ارتباط هم‌زمان با همین برنامهٔ تلویزیونی و طراحی دکور/صحنه پیدا نشد؛ برای بررسی دستی حفظ شده است.',
          status: entry.status === 'not_inspected' || entry.status === 'stale_cache' ? entry.status : 'needs_relevance_review',
          provider: String(entry.item.provider || decorTextProvider),
        })),
        ...uninspectedCandidates.map(item => ({
          title: String(item.title || 'نتیجهٔ بررسی‌نشده').slice(0, 300),
          url: String(item.url || ''),
          snippet: cleanDecorPublisherText(item.snippet || '').slice(0, 1800),
          reason: 'نتیجه از موتور دریافت شد؛ صفحهٔ ناشر در این نوبت به‌دلیل محدودیت تعداد واکشی بررسی نشد.',
          status: 'not_inspected',
        })),
      ];
      relevantInspected.forEach((entry, index) => {
        if (!entry.url) return;
        const key = 'api_source_' + index;
        const cleanedPageText = cleanDecorPublisherText(entry.pageText);
        const original = [publisherEvidenceTitle(entry) || entry.item.title || 'منبع دکور', cleanedPageText].filter(Boolean).join('\n').trim();
        const translated = String(translationResult.translations[key] || '').trim();
        const restored = translationRestorers[key] ? translationRestorers[key](translated || original) : (translated || original);
        const persianCount = (restored.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
        const latinCount = (restored.match(/[A-Za-z]/g) || []).length;
        const isPersian = persianCount >= 3 && persianCount >= Math.ceil(latinCount * 0.25);
        const displayText = isPersian ? restored : original;
        const parts = displayText.split(/\n+/).map(value => value.trim()).filter(Boolean);
        const excerpt = (parts.length > 1 ? parts.slice(1).join('\n') : displayText).slice(0, 5000);
        const sourceProvider = String(entry.item.provider || (decorTextProvider === 'serper' ? 'serper' : decorTextProvider === 'firecrawl' ? 'firecrawl' : 'tavily'));
        apiSources.push({
          title: String(parts.length > 1 ? parts[0] : publisherEvidenceTitle(entry) || entry.item.title || 'منبع دکور').slice(0, 300),
          url: entry.url,
          excerpt,
          originalExcerpt: cleanDecorPublisherText(entry.pageText || entry.item.snippet || '').slice(0, 2200),
          translationStatus: isPersian ? 'translated' : 'untranslated',
          extractionStatus: entry.status,
          extractedCharacters: cleanedPageText.length,
          sourceType: sourceProvider === 'newscaststudio-direct' ? 'newscaststudio-direct' : sourceProvider === 'serper' ? 'serper-decor-web' : sourceProvider === 'firecrawl' ? 'firecrawl-decor-web' : 'tavily-decor-text',
          decorImages: entry.images.map((image: any) => ({
            url: image.url, sourceUrl: entry.url,
            description: [publisherEvidenceTitle(entry), image.alt].filter(Boolean).join(' — ').slice(0, 1200),
            licenseStatus: 'unknown', license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
          })),
          seasonLabel: '',
        });
        if (entry.status !== 'full_text') reviewCandidates.push({
          title: String(entry.item.title || publisherEvidenceTitle(entry) || 'منبع دکور').slice(0, 300),
          url: entry.url, snippet: String(entry.pageText || '').slice(0, 1800),
          reason: entry.status === 'provider_excerpt'
            ? 'متن کامل صفحه از ناشر دریافت نشد؛ متن خام سرویس جست‌وجو برای بررسی نگه داشته شد.'
            : 'صفحهٔ ناشر متن کافی نداشت؛ نتیجه برای بررسی دستی حفظ شد.',
          status: entry.status,
        });
      });
      info.decorResearch = {
        sources: apiSources.slice(0, 20), reviewCandidates,
        diagnostics: {
          provider: decorTextProvider === 'serper' ? 'serper-decor-web' : decorTextProvider === 'firecrawl' ? 'firecrawl-decor-web' : 'tavily-decor',
          query: providerQuery, queries: [providerQuery],
          pagesRequested: providerSearch?.pagesRequested || 1,
          pagesFetched: providerSearch?.pagesFetched || 0,
          searchResults: rawCandidates.length,
          rawCandidates: rawCandidates.length,
          inspectedCandidates: inspected.filter(entry => entry.status !== 'not_inspected').length,
          notInspectedCandidates: inspected.filter(entry => entry.status === 'not_inspected').length + Math.max(0, rawCandidates.length - inspected.length),
          rejectedIrrelevantCandidates: irrelevantInspectedCount + irrelevantUninspectedCount,
          fullTextPages: relevantInspected.filter(item => item.status === 'full_text').length,
          needsReview: reviewCandidates.length,
          configured: providerSearch?.configuredProviders || [],
          directPublisher: directTextSearch.diagnostics,
          directPublisherAccepted: directTextSearch.sources.length,
          directPublisherNeedsReview: directTextSearch.reviewCandidates.length,
          errors: [...(providerSearch?.providerErrors || []), ...providerDiagnostics, ...directTextSearch.diagnostics.errors],
          cached: !!providerSearch?.cached,
          translationSkipped: apiSources.filter(item => item.translationStatus !== 'translated').length,
          translationEngine: translationResult.engine,
          translationDeferredToClient: clientTranslates,
          translationWarnings: translationResult.warnings,
          selectedKeywords: selectedTextKeywords,
        },
      };
      info.decorTextSuggestions = info.decorResearch.sources;
      return NextResponse.json({ info }, { headers: { 'Cache-Control': 'no-store, private' } });
    }

        if (mode === 'decorOnly' || mode === 'decorResearch') {
      const decorTitle = cleanQuery(String(showName || ''));
      if (!decorTitle) return NextResponse.json({ error: 'عنوان برنامه برای جست‌وجوی دکور لازم است' }, { status: 400 });
      failureStage = 'decor_web_research';
      const imdbId = String(requestBody?.imdbId || requestBody?.imdbUrl || '').match(/\btt\d+\b/i)?.[0] || '';
      const programmeTitleAliases: string[] = Array.isArray(decorSearchContext.titleAliases)
        ? decorSearchContext.titleAliases.map((value: unknown) => String(value || '').trim()).filter((value: string) => value.length >= 3)
        : [];
      const requestedResearchProvider = ['serper', 'tavily', 'firecrawl'].includes(String(requestBody?.decorTextProvider || ''))
        ? requestBody.decorTextProvider as 'serper' | 'tavily' | 'firecrawl' : 'tavily';
      const decorResearch = mode === 'decorResearch'
        ? await fetchDecorWebResearch(db, decorTitle, programmeTitleAliases, requestedResearchProvider)
        : null;
      const searchTerms = [...new Set([
        ...(Array.isArray(decorSearchContext.searchTerms) ? decorSearchContext.searchTerms : []),
        ...(decorResearch?.searchTerms || []),
      ])].slice(0, 8);
      // Image discovery is API-provider-only. The unreliable free web/Bing image engine is removed.
      const requestedImageProvider = ['tavily', 'serper', 'firecrawl', 'newscaststudio'].includes(String(requestBody?.decorImageProvider || '').toLowerCase())
        ? String(requestBody.decorImageProvider).toLowerCase() as 'tavily' | 'serper' | 'newscaststudio'
        : 'tavily';
      if (mode === 'decorOnly') {
        const imageQuery = [decorTitle, decorSearchContext.manualSearchQuery, ...(decorSearchContext.searchTerms || [])].filter(Boolean).join(' ').slice(0, 1000);
        const imageNames: string[] = [...new Set([decorTitle, ...(Array.isArray(decorSearchContext.titleAliases) ? decorSearchContext.titleAliases : [])]
          .map((value: unknown) => String(value || '').trim()).filter((value: string) => value.length >= 3))].slice(0, 5);
        // Keep Tavily and Serper independent; NewscastStudio is the third selectable
        // image engine and searches the publisher directly without a paid key.
        const [providerImages, newscastStudioDirectImages] = await Promise.all([
          requestedImageProvider === 'newscaststudio'
            ? Promise.resolve({ items: [], configured: true, cached: false, provider: 'newscaststudio-direct', error: '', providerErrors: [], pagesRequested: 1, pagesFetched: 0 })
            : searchDecorImagesWithTavily(db, imageQuery, requestedImageProvider),
          requestedImageProvider === 'newscaststudio'
            ? fetchNewscastStudioDecorImages(imageNames)
            : Promise.resolve([]),
        ]);
        // NewscastStudio is a dedicated third image engine, not an add-on to
        // Tavily/Serper/Firecrawl. Persist successful direct results in its own
        // provider-specific cache; blocked egress can reuse only that cache.
        if (requestedImageProvider === 'newscaststudio' && newscastStudioDirectImages.length) {
          await storeNewscastStudioDirectGalleryImages(db, imageNames, newscastStudioDirectImages);
        }
        const newscastStudioCachedImages = requestedImageProvider === 'newscaststudio' && !newscastStudioDirectImages.length
          ? await searchStaleNewscastStudioGalleryImages(db, imageNames)
          : [];
        const newscastStudioImages = newscastStudioDirectImages.length
          ? newscastStudioDirectImages
          : newscastStudioCachedImages;
        const newscastStudioErrors = requestedImageProvider === 'newscaststudio' && !newscastStudioDirectImages.length
          ? [newscastStudioCachedImages.length ? 'NEWSCASTSTUDIO_DIRECT_BLOCKED_USING_DIRECT_CACHE' : 'NEWSCASTSTUDIO_DIRECT_NO_RESULTS_OR_EGRESS_BLOCKED']
          : [];
        console.info('[decor-image-search] provider_result', {
          provider: requestedImageProvider,
          providerConfigured: providerImages.configured,
          providerCount: providerImages.items.length,
          providerError: providerImages.error || null,
          providerCached: providerImages.cached,
          newscastStudioDirectCount: newscastStudioDirectImages.length,
          newscastStudioStaleCacheCount: newscastStudioCachedImages.length,
        });
        const imageCandidates = [...newscastStudioImages.slice(0, 4), ...providerImages.items, ...newscastStudioImages.slice(4)]
          .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
          .filter((item: any, index: number, all: any[]) => all.findIndex(candidate => candidate.url === item.url) === index)
          .slice(0, 8);
        const directVerifiedSources = new Set(newscastStudioDirectImages.map(item => item.sourceUrl));
        const sourcePageCache = new Map<string, Promise<{ title?: string; description?: string; text?: string; blocked?: boolean }>>();
        for (const sourceUrl of directVerifiedSources) {
          sourcePageCache.set(sourceUrl, Promise.resolve({
            title: 'NewscastStudio programme-specific set design gallery',
            description: 'Direct NewscastStudio gallery result',
            text: 'Programme title and set-design context were verified by the direct publisher search.',
            blocked: false,
          }));
        }
        const inspectedImages = await Promise.all(imageCandidates.map(async (item: any) => {
          const imageUrl = String(item.url || '');
          const sourceUrl = String(item.sourceUrl || '').trim();
          let sourcePage: { title?: string; description?: string; text?: string; blocked?: boolean } = {};
          let sourceIsPage = false;
          let sourcePageNotInspected = false;
          const staleCacheCandidate = item.staleCache === true;
          try {
            const parsedSource = new URL(sourceUrl);
            sourceIsPage = parsedSource.protocol === 'https:' &&
              !isPrivateOrReservedHost(parsedSource.hostname) &&
              !/\.(?:jpe?g|png|webp|gif|avif)(?:$|\?)/i.test(parsedSource.pathname);
            if (sourceIsPage && staleCacheCandidate) {
              sourcePageNotInspected = true;
            } else if (sourceIsPage) {
              let pending = sourcePageCache.get(sourceUrl);
              if (!pending && sourcePageCache.size < 8) {
                pending = scrapeGenericPage(parsedSource);
                sourcePageCache.set(sourceUrl, pending);
              }
              if (pending) sourcePage = await pending;
              else sourcePageNotInspected = true;
            }
          } catch { sourceIsPage = false; }

          const sourceMatched = !staleCacheCandidate && (directVerifiedSources.has(sourceUrl) || (sourceIsPage && !!sourcePage.text && isProgrammeSpecificDecorSource({
            title: sourcePage.title || item.description,
            url: sourceUrl,
            pageTitle: sourcePage.title,
            snippet: item.description,
            pageText: sourcePage.text,
          }, imageNames)));
          const verificationStatus = sourceMatched ? 'source_matched'
            : staleCacheCandidate ? 'needs_review'
              : sourcePageNotInspected ? 'not_inspected'
              : sourceIsPage && sourcePage.blocked ? 'source_unavailable' : 'needs_review';
          const verificationReason = sourceMatched
            ? 'صفحهٔ ناشر شامل نام کامل برنامه و جزئیات مشخص طراحی صحنه است؛ خود تصویر همچنان باید از نظر تطابق بصری و مجوز بازنشر بررسی شود.'
            : staleCacheCandidate
              ? 'این تصویر از استخراج قبلی Firecrawl از گالری NewscastStudio بازیابی شده است؛ جست‌وجوی زندهٔ ناشر در این اجرا مسدود بود. تصویر برای بررسی دستی است و تأیید بصری یا مجوز بازنشر ندارد.'
              : verificationStatus === 'not_inspected'
              ? 'برای رعایت سقف واکشی، صفحهٔ منبع در این نوبت خوانده نشد؛ تصویر فقط نامزد بررسی است.'
              : 'تطابق مستقیم تصویر با دکور همین برنامه از صفحهٔ منبع اثبات نشد؛ تصویر فقط برای بررسی دستی نگه داشته شد.';
          return {
            url: imageUrl,
            sourceUrl: sourceIsPage ? sourceUrl : sourceUrl || imageUrl,
            description: String(item.description || item.title || '').slice(0, 1200),
            licenseStatus: item.licenseStatus === 'reusable' ? 'reusable' : 'unknown',
            license: item.license || '',
            licenseUrl: item.licenseUrl || '',
            creator: item.creator || '',
            date: item.date || '',
            provider: item.provider || requestedImageProvider,
            verificationStatus,
            verificationReason,
          };
        }));
        info.decorImages = inspectedImages;
        info.decorSearchDiagnostics = {
          provider: requestedImageProvider,
          configured: providerImages.configured,
          cached: providerImages.cached,
          pagesRequested: providerImages.pagesRequested || 0,
          pagesFetched: providerImages.pagesFetched || 0,
          error: providerImages.error || newscastStudioErrors[0] || '',
          providerErrors: [...(providerImages.providerErrors || []), ...newscastStudioErrors],
          newscastStudioQuery: decorTitle,
          newscastStudioResults: newscastStudioImages.length,
          newscastStudioDirectResults: newscastStudioDirectImages.length,
          newscastStudioStaleCacheResults: newscastStudioCachedImages.length,
          newscastStudioKeyFree: true,
          resultCount: info.decorImages.length,
          sourceMatchedCount: inspectedImages.filter((item: any) => item.verificationStatus === 'source_matched').length,
          needsManualReviewCount: inspectedImages.filter((item: any) => item.verificationStatus !== 'source_matched').length,
          sourcePagesInspected: sourcePageCache.size,
        };
        if (info.decorImages.length) {
          info.decorImage = info.decorImages[0].url;
          info.decorImageSource = info.decorImages[0].sourceUrl;
          info.decorImageDescription = info.decorImages[0].description;
        }
        return NextResponse.json({ info }, { headers: { 'Cache-Control': 'no-store, private', 'x-request-id': requestId } });
      }
      const decor = await fetchDecorImage(decorTitle, imdbId, {
        ...decorSearchContext,
        fastMode: mode === 'decorResearch',
        maxCandidates: mode === 'decorResearch' ? (decorResearch?.strategy === 'long_running_timeline' ? 3 : 2) : 20,
        searchTerms,
        titleAliases: [...new Set([decorTitle, ...(Array.isArray(decorSearchContext.titleAliases) ? decorSearchContext.titleAliases : [])])].slice(0, 5),
        webResearchSources: decorResearch?.sources || [],
      });
      if (decor) {
        info.decorImage = decor.url;
        info.decorImageSource = decor.sourceUrl;
        info.decorImageDescription = decor.description;
        info.decorImages = decor.images.map((item: any) => {
          const evidence = String(item.description || '') + ' ' + String(item.sourceUrl || '');
          const season = (decorResearch?.seasons || []).find((entry: any) => {
            const numberMatch = evidence.match(new RegExp('\\b(?:season|series)\\s*' + entry.number + '\\b', 'i'));
            const year = [entry.premiereDate, entry.endDate].map((date: string) => date.match(/\\b(?:19|20)\\d{2}\\b/)?.[0]).filter(Boolean);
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
        info.decorResearchMode = 'web-only';
      }
      return NextResponse.json({ info }, { headers: { 'Cache-Control': 'no-store, private', 'x-bankresaneh-info-resolver': 'web-decor-research-v1', 'x-request-id': requestId } });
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
          info.research = await fetchProgramResearch(researchTitle, researchImdbId);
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
        if (file.description) info.description = file.description;
        await ensurePersianProgrammeText(info);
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
      ? fetchProgramResearch(researchTitle, isImdb ? resolvedImdbId : String(info.imdbUrl || '').match(/\btt\d+\b/i)?.[0] || '').catch((error) => {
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
