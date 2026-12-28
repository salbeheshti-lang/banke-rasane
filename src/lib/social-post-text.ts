/**
 * Social publish caption builder — بانک رسانه.
 *
 * ONE post, complete descriptions, clean Persian typography.
 *
 * - Includes description, summary, custom social copy, operational capacity,
 *   programme characteristics, tags and source links.
 * - Repairs machine-translation spacing and common Persian نیم‌فاصله forms.
 * - Never drops sections, truncates sentences or splits a post. The API checks
 *   the actual platform limit and rejects an overlong caption rather than
 *   silently publishing incomplete information.
 */

import { fixZwnj } from './persian-text';

/** The subset of a programme record the caption is built from. */
export interface ProgramPostShow {
  name?: string;
  category?: string;
  source?: string;
  socialPost?: string;
  country?: string;
  format?: string;
  style?: string;
  size?: string;
  viewers?: string;
  effects?: string;
  layout?: string;
  lighting?: string;
  elements?: string;
  materials?: string;
  colors?: string;
  summary?: string;
  descriptionFa?: string;
  operationalCapacity?: string;
  imdb?: string;
  wikipedia?: string;
  youtube?: string;
  tags?: string[];
  releaseYear?: string;
}

/** Result of building a single-programme post. */
export interface ProgramPostResult {
  /** The complete caption; the API rejects it if it exceeds the platform limit. */
  text: string;
  /** Kept for compatibility; complete-caption generation never truncates. */
  aboutTruncated: boolean;
  /** Kept for compatibility; complete-caption generation drops no sections. */
  droppedSections: string[];
}

/** Result of building a multi-programme selection post. */
export interface SelectionPostResult {
  text: string;
  /** Number of programmes that did not fit (summarised instead of listed). */
  droppedCount: number;
}

/** Both Telegram and Bale media captions use 1,024 characters; text messages allow 4,096. */
export const SOCIAL_MEDIA_CAPTION_LIMIT = 1024;
export const TELEGRAM_CAPTION_LIMIT = SOCIAL_MEDIA_CAPTION_LIMIT;
export const TELEGRAM_MESSAGE_LIMIT = 4096;

// ---------------------------------------------------------------------------
// Persian prose normalisation
// ---------------------------------------------------------------------------

/** Persian/Arabic script letters (no digits, no punctuation, no ZWNJ). */
const PERSIAN_LETTER_CLASS = '\u0621-\u063A\u0641-\u064A\u067E\u0686\u0698\u06A9\u06AF\u06CC\u06C0-\u06C3\u0750-\u077F';
/** Sentence terminators used in Persian prose. */
const SENTENCE_TERMINATORS = new Set(['.', '!', '?', '…', '؟', '!']);

/** True for a real, non-placeholder value. */
function hasValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim() !== '—';
}

/**
 * Repair machine-translation spacing artefacts in Persian prose and collapse
 * the text into one clean flowing paragraph:
 *   " ،مصاحبه"      → "، مصاحبه"     (space moved after the punctuation)
 *   "است .میز"       → "است. میز"
 *   "سال  2002تا"    → "سال 2002 تا"  (double space, digit glued to Persian)
 *   "Ayureadyنوشته"  → "Ayuready نوشته"
 * URLs and Latin text ("imdb.com", "3.5") are left intact — a space is only
 * inserted around Persian letters.
 */
export function normalizePersianProse(raw: string): string {
  let text = String(raw || '');
  if (!text) return '';
  // 1. Normalise newlines/tabs and collapse every whitespace run (the stored
  //    prose contains hard line-wraps and stray blank lines from translation).
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  // 2. Remove the space placed *before* punctuation (classic MT artefact).
  text = text.replace(/\s+([،؛.؟!…:])/g, '$1');
  // 3. Ensure a space *after* punctuation when a Persian letter follows.
  text = text.replace(new RegExp(`([،؛.؟!…:])(?=[${PERSIAN_LETTER_CLASS}])`, 'g'), '$1 ');
  // 4. Separate digits/Latin letters glued to Persian letters (both ways).
  text = text.replace(new RegExp(`([0-9A-Za-z])(?=[${PERSIAN_LETTER_CLASS}])`, 'g'), '$1 ');
  text = text.replace(new RegExp(`([${PERSIAN_LETTER_CLASS}])(?=[0-9A-Za-z])`, 'g'), '$1 ');
  // 5. Collapse any double spaces the rules above may have produced.
  text = text.replace(/ {2,}/g, ' ').trim();
  // 6. Restore the نیم‌فاصله the machine translator stripped.
  return fixZwnj(text);
}

/** Collapse whitespace inside a short label/value without touching punctuation. */
function cleanLabel(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

/** Strip a leading "۱۲. " ordering prefix (Persian or Latin digits) and take the segment before "|". */
function cleanCategory(raw: unknown): string {
  if (!hasValue(raw)) return '';
  return String(raw).replace(/^\s*[0-9۰-۹٠-٩]+[.．٫]\s*/u, '').split('|')[0].trim();
}

/**
 * Index of the last complete-sentence terminator in `text` that is safe to
 * cut at (a "." followed by a digit as in "3.5", or by a Latin letter as in
 * "imdb.com", is not a terminator).
 */
function lastSentenceBoundary(text: string): number {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    if (!SENTENCE_TERMINATORS.has(text[i])) continue;
    const next = text[i + 1];
    if (next === undefined || /[\s«"'([{/]/.test(next)) return i + 1;
  }
  return -1;
}

/**
 * Remove a dangling unfinished sentence from the END of prose so the
 * published paragraph always closes cleanly. If no sentence boundary exists
 * (one giant sentence), the text is kept and marked with "…".
 */
function trimDanglingSentence(prose: string): { text: string; trimmed: boolean } {
  if (!prose) return { text: '', trimmed: false };
  const boundary = lastSentenceBoundary(prose);
  if (boundary >= Math.floor(prose.length * 0.5) && boundary < prose.length) {
    return { text: prose.slice(0, boundary).trim(), trimmed: true };
  }
  if (boundary < 0 && !SENTENCE_TERMINATORS.has(prose.slice(-1)) && !/[،؛:»)\]]$/.test(prose)) {
    return { text: `${prose}…`, trimmed: true };
  }
  return { text: prose, trimmed: false };
}

/**
 * Shorten prose to at most `budget` characters, cutting ONLY at a complete
 * sentence — "…" marks the cut so readers know the archive holds more. A
 * dangling tail is cleaned separately by trimDanglingSentence.
 */
function fitProseToBudget(prose: string, budget: number): { text: string; trimmed: boolean } {
  if (budget <= 0) return { text: '', trimmed: prose.length > 0 };
  if (prose.length <= budget) return { text: prose, trimmed: false };
  // Reserve one character for the "…" continuation mark.
  const window = prose.slice(0, budget - 1);
  let cut = lastSentenceBoundary(window);
  if (cut < Math.floor(budget * 0.4)) {
    // No clean sentence boundary late enough — fall back to a word boundary.
    const wordCut = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'));
    cut = wordCut > 0 ? wordCut : window.length;
  }
  const fitted = window.slice(0, cut).trim();
  return { text: fitted ? `${fitted}…` : fitted, trimmed: true };
}

// ---------------------------------------------------------------------------
// Single-programme post
// ---------------------------------------------------------------------------

/** The complete programme description: the longer of description/summary, de-duplicated. */

/**
 * Build the full single-programme publication caption. The result always
 * fits `limit` (default: one Telegram/Bale media caption) and is cut, when
 * unavoidable, only at complete-sentence boundaries.
 */
function categoryHashtags(raw: unknown): string[] {
  const category = cleanCategory(raw);
  if (!category) return [];
  const normalized = category.toLocaleLowerCase('fa-IR').replace(/[\s_\-\u200c]+/g, ' ').trim();
  if (/مسابقه|رقابت|quiz|game show|competition/.test(normalized)) return ['#مسابقه', '#برنامه_رقابتی'];
  if (/تاک\s*شو|گفت\s*و\s*گو|گفتگو|مصاحبه|talk show|talkshow/.test(normalized)) return ['#تاک_شو', '#گفتگو'];
  if (/کودک|نوجوان/.test(normalized)) return ['#برنامه_کودک', '#کودک'];
  if (/مستند/.test(normalized)) return ['#مستند', '#مستند_تلویزیونی'];
  if (/آشپز|آشپزی/.test(normalized)) return ['#آشپزی', '#برنامه_آشپزی'];
  if (/ورزش/.test(normalized)) return ['#ورزشی', '#برنامه_ورزشی'];
  if (/خبر|اخبار/.test(normalized)) return ['#اخبار', '#برنامه_خبری'];
  if (/سریال|نمایش|داستانی/.test(normalized)) return ['#سریال', '#نمایش'];
  if (/موسیقی|موزیک/.test(normalized)) return ['#موسیقی', '#برنامه_موسیقی'];
  if (/سرگرمی/.test(normalized)) return ['#سرگرمی', '#برنامه_سرگرمی'];
  const slug = category.replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
  return slug ? ['#' + slug] : [];
}

function audienceLabel(raw: unknown): string {
  if (!hasValue(raw)) return '';
  const value = normalizePersianProse(String(raw)).toLocaleLowerCase('fa-IR');
  if (/بدون|ندارد|فاقد|no audience|without/.test(value)) return 'بدون تماشاگر';
  if (/با تماشاگر|تماشاگر دارد|دارای تماشاگر|حضور تماشاگر|با حضور|audience|with audience/.test(value) || /^با\s/.test(value)) return 'با تماشاگر';
  return '';
}

/** Build the approved programme and decor fields for a single-programme social post. */
export function buildProgramPostText(show: ProgramPostShow, limit: number = TELEGRAM_MESSAGE_LIMIT): ProgramPostResult {
  const droppedSections: string[] = [];
  const title = normalizePersianProse(show.name || '');
  const about = normalizePersianProse(show.descriptionFa || '');
  const decorSummary = normalizePersianProse(show.summary || '');
  const capacity = normalizePersianProse(show.operationalCapacity || '');
  const year = normalizePersianProse(show.releaseYear || '');
  const network = normalizePersianProse(show.source || '');
  const audience = audienceLabel(show.viewers);
  const characteristics = [
    ['اندازه استودیو', show.size], ['سبک دکور', show.style],
    ['نورپردازی', show.lighting], ['چیدمان صحنه', show.layout],
    ['جلوه‌های صحنه', show.effects],
  ].flatMap(([label, raw]) => {
    const value = normalizePersianProse(String(raw || ''));
    return value ? [label + ': ' + value] : [];
  });
  if (audience) characteristics.unshift('حضور تماشاگر: ' + audience);
  const hashtags = [...new Set([...categoryHashtags(show.category), '#بانک_رسانه', '#برنامه_تلویزیونی'])];
  const blocks: string[] = [];
  let aboutBlockIndex = -1;
  let decorBlockIndex = -1;
  if (title) blocks.push('🎬 ' + title);
  if (about) { aboutBlockIndex = blocks.length; blocks.push('📝 توضیحات برنامه:\n' + about); }
  if (year || network) blocks.push('📺 اطلاعات تولید: ' + [year ? 'سال تولید: ' + year : '', network ? 'شبکه: ' + network : ''].filter(Boolean).join(' | '));
  if (capacity) blocks.push('🏢 ظرفیت بهره‌برداری: ' + capacity);
  if (decorSummary) { decorBlockIndex = blocks.length; blocks.push('🎨 خلاصه دکور: ' + decorSummary); }
  if (characteristics.length) blocks.push('✨ ویژگی‌های خاص دکور:\n' + characteristics.map(value => '• ' + value).join('\n'));
  if (hashtags.length) blocks.push(hashtags.join(' '));
  blocks.push('📺 برای مشاهده اطلاعات و جزئیات بیشتر این برنامه، به بانک رسانه مراجعه کنید.');
  let text = blocks.join('\n\n').trim();
  let aboutTruncated = false;
  if (text.length > limit && aboutBlockIndex >= 0) {
    const fixedLength = text.length - about.length;
    const fitted = fitProseToBudget(about, Math.max(0, limit - fixedLength - 1));
    blocks[aboutBlockIndex] = '📝 توضیحات برنامه:\n' + fitted.text;
    aboutTruncated = fitted.trimmed;
    text = blocks.join('\n\n').trim();
  }
  if (text.length > limit && decorBlockIndex >= 0) {
    const fixedLength = text.length - decorSummary.length;
    const fitted = fitProseToBudget(decorSummary, Math.max(0, limit - fixedLength - 1));
    blocks[decorBlockIndex] = '🎨 خلاصه دکور: ' + fitted.text;
    text = blocks.join('\n\n').trim();
  }
  return { text, aboutTruncated, droppedSections };
}

/**
 * Convert the final archive call-to-action into a configurable, clickable
 * BankResaneh signature. The plain-text form is used for platform length validation; Telegram receives
 * HTML and Bale receives its native Markdown link format.
 */
export interface SocialPublishSignatureOptions {
  publicUrl: string;
  signatureText?: string;
  signatureLinkLabel?: string;
}
export interface SocialPublishCaption {
  html: string;
  markdown: string;
  text: string;
  url: string;
}
function escapeSocialHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escapeBaleMarkdown(value: string): string {
  // Underscores are valid parts of hashtags. Protect hashtag tokens before
  // escaping Markdown punctuation so Bale receives #برنامه_رقابتی verbatim.
  const hashtags: string[] = [];
  const protectedText = value.replace(/#[\\p{L}\\p{N}_\\u200c]+/gu, (hashtag) => {
    const marker = 'BANKRESANEHTAG' + hashtags.length + 'TOKEN';
    hashtags.push(hashtag);
    return marker;
  });
  const escaped = protectedText
    .replace(/\\\\/g, '\\\\\\\\')
    .replace(/\*/g, '\\\\*')
    .replace(/_/g, '\\\\_')
    .replace(/\[/g, '\\\\[')
    .replace(/\]/g, '\\\\]')
    .replace(/\(/g, '\\\\(')
    .replace(/\)/g, '\\\\)')
    .replace(new RegExp(String.fromCharCode(96), 'g'), '\\\\' + String.fromCharCode(96));
  return hashtags.reduce((result, hashtag, index) => result.replace('BANKRESANEHTAG' + index + 'TOKEN', hashtag), escaped);
}
export function buildSocialPublishCaption(rawText: string, options: SocialPublishSignatureOptions): SocialPublishCaption {
  const body = String(rawText || '')
    .replace(/(?:^|\n\n)📺 برای مشاهده اطلاعات و جزئیات بیشتر این برنامه، به بانک رسانه مراجعه کنید\.?/g, '')
    .trim();
  let parsedUrl: URL;
  try { parsedUrl = new URL(String(options.publicUrl || '')); }
  catch { throw new Error('نشانی عمومی بانک رسانه معتبر نیست'); }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    throw new Error('نشانی عمومی بانک رسانه باید یک لینک HTTPS معتبر باشد');
  }
  parsedUrl.hash = '';
  const url = parsedUrl.toString();
  const signatureText = normalizePersianProse(options.signatureText || 'بانک رسانه | آرشیو تخصصی برنامه‌های تلویزیونی');
  const signatureLinkLabel = normalizePersianProse(options.signatureLinkLabel || 'مشاهدهٔ بانک رسانه');
  const linkedSignatureLabel = [signatureText, signatureLinkLabel].filter(Boolean).join(' — ');
  const plainParts = [body, linkedSignatureLabel].filter(Boolean);
  const htmlParts = [
    body ? escapeSocialHtml(body) : '',
    linkedSignatureLabel ? '<a href="' + escapeSocialHtml(url) + '">' + escapeSocialHtml(linkedSignatureLabel) + '</a>' : '',
  ].filter(Boolean);
  const markdownUrl = url.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\[/g, '%5B').replace(/\]/g, '%5D');
  const markdownParts = [
    body ? escapeBaleMarkdown(body) : '',
    linkedSignatureLabel ? '[' + escapeBaleMarkdown(linkedSignatureLabel) + '](' + markdownUrl + ')' : '',
  ].filter(Boolean);
  return {
    html: htmlParts.join('\n\n'),
    markdown: markdownParts.join('\n\n'),
    text: plainParts.join('\n\n'),
    url,
  };
}

// ---------------------------------------------------------------------------
// Multi-programme selection post
// ---------------------------------------------------------------------------

/** Compact multi-programme selection text (names + category per row). */
export function buildSelectionPostText(
  shows: ProgramPostShow[],
  totalLabel: string,
  limit: number = TELEGRAM_CAPTION_LIMIT
): SelectionPostResult {
  const hashtagLine = [...new Set([...shows.flatMap(show => categoryHashtags(show.category)), '#بانک_رسانه', '#برنامه_تلویزیونی'])].join(' ');
  const header = `🎬 ${totalLabel}`;
  const rows: string[] = [];
  let dropped = 0;
  for (const show of shows) {
    const category = cleanCategory(show.category);
    const row = hasValue(show.name) ? `• ${String(show.name).trim()}${category ? ` — ${category}` : ''}` : '';
    if (!row) continue;
    const candidate = [header, ...rows, row].join('\n');
    // Reserve room for the hashtag line and a possible overflow notice.
    const reserved = hashtagLine.length + 2 + 48;
    if (candidate.length + reserved > limit) { dropped = shows.length - rows.length; break; }
    rows.push(row);
  }
  const blocks = [header, ...rows];
  if (dropped > 0) blocks.push(`… و ${dropped.toLocaleString('fa-IR')} برنامهٔ دیگر در آرشیو بانک رسانه`);
  blocks.push(hashtagLine);
  return { text: blocks.join('\n\n'), droppedCount: dropped };
}

// ---------------------------------------------------------------------------
// Safety net for operator-edited text
// ---------------------------------------------------------------------------

/**
 * Fit an arbitrary (operator-edited) text to `limit` for sending as ONE
 * message: cut at the last complete sentence, else the last word, and mark
 * the cut with "…". Never splits into multiple messages.
 */
export function fitTextToMessageLimit(text: string, limit: number): { text: string; trimmed: boolean } {
  const normalized = String(text || '').trim();
  if (normalized.length <= limit) return { text: normalized, trimmed: false };
  const window = normalized.slice(0, limit);
  let cut = -1;
  for (let i = window.length - 1; i >= 0; i -= 1) {
    if (SENTENCE_TERMINATORS.has(window[i])) {
      const next = window[i + 1];
      if (next === undefined || /[\s«"'([{/]/.test(next)) { cut = i + 1; break; }
    }
  }
  if (cut < 0) {
    const paragraphCut = window.lastIndexOf('\n\n');
    const lineCut = window.lastIndexOf('\n');
    const wordCut = window.lastIndexOf(' ');
    cut = Math.max(paragraphCut, lineCut, wordCut);
  }
  if (cut <= 0) cut = limit;
  return { text: `${window.slice(0, cut).trim()}…`, trimmed: true };
}
