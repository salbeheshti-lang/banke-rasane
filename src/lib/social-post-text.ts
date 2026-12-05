/**
 * Social publish caption builder — بانک رسانه.
 *
 * Builds the full publication text for a programme from every descriptive
 * field shown on its archive detail page (about, decor specifications,
 * decor summary, operational capacity, links, tags), organised with a
 * restrained set of section icons suitable for an organisational channel:
 * one sober icon per section, plain "• label: value" rows for the
 * specification grid, no decorative clutter.
 */

/** The subset of a programme record the caption is built from. */
export interface ProgramPostShow {
  name?: string;
  category?: string;
  country?: string;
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

/** True when a value carries real content (never an em-dash placeholder). */
function hasValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim() !== '—';
}

/** Strip a leading "۱۲. " ordering prefix (Persian or Latin digits) and take the segment before "|". */
function cleanCategory(raw: unknown): string {
  if (!hasValue(raw)) return '';
  return String(raw).replace(/^[۰-۹0-9]+\.\s*/, '').split('|')[0].trim();
}

/**
 * Full single-programme publication text. Sections mirror the archive
 * detail page exactly; everything the operator has filled in travels
 * with the post — nothing is silently dropped or summarised.
 */
export function buildProgramPostText(show: ProgramPostShow): string {
  const parts: string[] = [];

  parts.push(`🎬 ${String(show.name || '').trim()}`);

  const category = cleanCategory(show.category);
  if (category) parts.push(`🗂 دسته‌بندی: ${category}`);
  if (hasValue(show.country)) parts.push(`🌍 کشور: ${show.country!.trim()}`);

  if (hasValue(show.descriptionFa)) {
    parts.push(['📝 دربارهٔ برنامه', show.descriptionFa!.trim()].join('\n'));
  }

  const specs: Array<[string, unknown]> = [
    ['سبک دکور', show.style],
    ['اندازهٔ استودیو', show.size],
    ['تماشاگر', show.viewers],
    ['جلوه‌ها', show.effects],
    ['چیدمان', show.layout],
    ['نورپردازی', show.lighting],
    ['عناصر دکور', show.elements],
    ['مواد', show.materials],
    ['رنگ‌آمیزی', show.colors],
  ];
  const specLines = specs
    .filter(([, value]) => hasValue(value))
    .map(([label, value]) => `• ${label}: ${String(value).trim()}`);
  if (specLines.length) parts.push(['🎨 مشخصات دکور و صحنه', ...specLines].join('\n'));

  if (hasValue(show.summary)) {
    parts.push(['📋 خلاصهٔ دکور', show.summary!.trim()].join('\n'));
  }

  if (hasValue(show.operationalCapacity)) {
    parts.push(['⚙️ ظرفیت بهره‌برداری', show.operationalCapacity!.trim()].join('\n'));
  }

  const links: string[] = [];
  if (hasValue(show.imdb)) links.push(`• IMDb: ${show.imdb!.trim()}`);
  if (hasValue(show.wikipedia)) links.push(`• ویکی‌پدیا: ${show.wikipedia!.trim()}`);
  if (hasValue(show.youtube)) links.push(`• YouTube: ${show.youtube!.trim()}`);
  if (links.length) parts.push(['🔗 منابع', ...links].join('\n'));

  if (Array.isArray(show.tags) && show.tags.length) {
    const tags = show.tags.filter((tag) => typeof tag === 'string' && tag.trim()).join('، ');
    if (tags) parts.push(`🔖 برچسب‌ها: ${tags}`);
  }

  parts.push('\n#بانک_رسانه #تاک_شو #برنامه_تلویزیونی');
  return parts.join('\n\n');
}

/** Compact multi-programme selection text (names + category per row). */
export function buildSelectionPostText(shows: ProgramPostShow[], totalLabel: string): string {
  const rows = shows.map((show) => {
    const category = cleanCategory(show.category);
    return hasValue(show.name) ? `• ${String(show.name).trim()}${category ? ` — ${category}` : ''}` : '';
  }).filter(Boolean);
  return [
    `🎬 ${totalLabel}`,
    ...rows,
    '\n📦 برای مشاهدهٔ جزئیات کامل هر برنامه، روی نام آن در آرشیو کلیک کنید.',
    '\n#بانک_رسانه #تاک_شو #برنامه_تلویزیونی',
  ].join('\n\n');
}

/** Telegram family hard limits (Telegram and Bale behave identically). */
export const TELEGRAM_CAPTION_LIMIT = 1024;
export const TELEGRAM_MESSAGE_LIMIT = 4096;

/**
 * Split a long text into publishable pieces without dropping a character:
 * the first piece is sized for a media caption (1024), the remainder for
 * standalone messages (4096). Splits fall on paragraph, line, or word
 * boundaries — never inside a word or a URL.
 */
export function splitTelegramText(
  text: string,
  captionLimit: number = TELEGRAM_CAPTION_LIMIT,
  messageLimit: number = TELEGRAM_MESSAGE_LIMIT
): { caption: string; remainderChunks: string[] } {
  const normalized = (text || '').trim();
  if (!normalized) return { caption: '', remainderChunks: [] };

  const caption = cutAtBoundary(normalized, captionLimit);
  let remainder = normalized.slice(caption.length).replace(/^\s+/, '');
  const chunks: string[] = [];
  while (remainder.length > 0) {
    const piece = cutAtBoundary(remainder, messageLimit);
    chunks.push(piece.trim());
    remainder = remainder.slice(piece.length).replace(/^\s+/, '');
  }
  return { caption, remainderChunks: chunks };
}

/** Largest prefix of `text` that fits `limit`, cut at a clean boundary. */
function cutAtBoundary(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const window = text.slice(0, limit);
  for (const marker of ['\n\n', '\n', ' ', '؛', '،', '.']) {
    const index = window.lastIndexOf(marker);
    if (index >= Math.floor(limit * 0.5)) {
      return window.slice(0, index);
    }
  }
  return window;
}
