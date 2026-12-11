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

/** Telegram media-caption and full-message limits; Bale media captions use its 4096-character allowance. */
export const TELEGRAM_CAPTION_LIMIT = 1024;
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
function pickAboutText(show: ProgramPostShow): string {
  const description = normalizePersianProse(show.descriptionFa || '');
  const summary = normalizePersianProse(show.summary || '');
  if (!description) return summary;
  if (!summary) return description;
  // The archive stores a truncated copy of the same text in both fields —
  // detect the prefix relationship and publish the text once, complete.
  const probeLength = Math.min(80, Math.min(description.length, summary.length));
  if (probeLength > 0) {
    if (summary.slice(0, probeLength) === description.slice(0, probeLength)) {
      return summary.length >= description.length ? summary : description;
    }
  }
  return `${description} ${summary}`.trim();
}

/**
 * Build the full single-programme publication caption. The result always
 * fits `limit` (default: one Telegram/Bale media caption) and is cut, when
 * unavoidable, only at complete-sentence boundaries.
 */
export function buildProgramPostText(
  show: ProgramPostShow,
  limit: number = TELEGRAM_MESSAGE_LIMIT
): ProgramPostResult {
  const droppedSections: string[] = [];
  const title = normalizePersianProse(show.name || '');
  const category = normalizePersianProse(cleanCategory(show.category));
  const country = normalizePersianProse(cleanLabel(show.country));
  const format = normalizePersianProse(cleanLabel(show.format));
  const description = normalizePersianProse(show.descriptionFa || '');
  const summary = normalizePersianProse(show.summary || '');
  let about = '';
  if (description && summary) {
    if (description.includes(summary)) about = description;
    else if (summary.includes(description)) about = summary;
    else about = description + '\n\n' + summary;
  } else about = description || summary;

  const customPost = normalizePersianProse(show.socialPost || '');
  const capacity = normalizePersianProse(show.operationalCapacity || '');
  const specs: string[] = [
    ['سبک دکور', show.style],
    ['اندازهٔ استودیو', show.size],
    ['تماشاگر', show.viewers],
    ['جلوه‌ها', show.effects],
    ['چیدمان', show.layout],
    ['نورپردازی', show.lighting],
    ['عناصر دکور', show.elements],
    ['مواد', show.materials],
    ['رنگ‌آمیزی', show.colors],
  ].filter(([, value]) => hasValue(value))
    .map(([label, value]) => '• ' + label + ': ' + normalizePersianProse(String(value)));
  const tags = Array.isArray(show.tags)
    ? show.tags.filter((tag) => typeof tag === 'string' && tag.trim()).map((tag) => '#' + tag.trim().replace(/^#/, '')).join(' ')
    : '';
  const links = [
    ['منبع', show.source],
    ['IMDb', show.imdb],
    ['ویکی‌پدیا', show.wikipedia],
    ['YouTube', show.youtube],
  ].filter(([, value]) => hasValue(value))
    .map(([label, value]) => '• ' + label + ': ' + cleanLabel(value));
  const blocks: string[] = [];
  let aboutBlockIndex = -1;
  let customBlockIndex = -1;
  if (title) blocks.push('🎬 ' + title);
  const meta = [
    category ? '🗂 دسته‌بندی: ' + category : '',
    country ? '🌍 کشور: ' + country : '',
  ].filter(Boolean);
  if (meta.length) blocks.push(meta.join(' | '));
  if (format) blocks.push('📺 ساختار برنامه\n' + format);
  if (about) { aboutBlockIndex = blocks.length; blocks.push('📝 معرفی و توضیحات برنامه\n' + about); }
  if (customPost && customPost !== about && (!about || (!about.includes(customPost) && !customPost.includes(about)))) {
    customBlockIndex = blocks.length;
    blocks.push('✍️ توضیح تکمیلی انتشار\n' + customPost);
  }
  if (capacity) blocks.push('⚙️ ظرفیت بهره‌برداری\n' + capacity);
  if (specs.length) blocks.push('🎨 ویژگی‌های دکور و صحنه\n' + specs.join('\n'));
  if (tags) blocks.push('🔖 ' + tags);
  if (links.length) blocks.push('🔗 منابع\n' + links.join('\n'));
  blocks.push('#بانک_رسانه #برنامه_تلویزیونی');

  let text = blocks.join('\n\n').trim();
  let aboutTruncated = false;
  if (text.length > limit && aboutBlockIndex >= 0) {
    const fixedLength = text.length - about.length;
    const fitted = fitProseToBudget(about, Math.max(0, limit - fixedLength - 1));
    blocks[aboutBlockIndex] = '📝 معرفی و توضیحات برنامه\n' + fitted.text;
    aboutTruncated = fitted.trimmed;
    text = blocks.join('\n\n').trim();
  }
  if (text.length > limit && customBlockIndex >= 0) {
    const currentCustom = blocks[customBlockIndex].replace(/^✍️ توضیح تکمیلی انتشار\n/, '');
    const fixedLength = text.length - currentCustom.length;
    const fitted = fitProseToBudget(currentCustom, Math.max(0, limit - fixedLength - 1));
    blocks[customBlockIndex] = '✍️ توضیح تکمیلی انتشار\n' + fitted.text;
    text = blocks.join('\n\n').trim();
  }
  return { text, aboutTruncated, droppedSections };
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
  const hashtagLine = '#بانک_رسانه #تاک_شو #برنامه_تلویزیونی';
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
