const SOCIAL_PERSIAN_LETTERS = '\u0621-\u063A\u0641-\u064A\u067E\u0686\u0698\u06A9\u06AF\u06CC\u06C0-\u06C3\u0750-\u077F';

/** Repair punctuation, glued Persian/Latin words, spacing and common ZWNJ forms. */
export function normalizeSocialProse(value) {
  let text = String(value || '').normalize('NFKC').replace(/\r\n?/g, '\n');
  text = text.replace(/[ \t]+/g, ' ').replace(/[ \t]*\n[ \t]*/g, '\n').trim();
  text = text.replace(/\s+([،؛.؟!…:])/g, '$1');
  text = text.replace(new RegExp('([،؛.؟!…:])(?=[' + SOCIAL_PERSIAN_LETTERS + '])', 'g'), '$1 ');
  text = text.replace(new RegExp('([0-9A-Za-z])(?=[' + SOCIAL_PERSIAN_LETTERS + '])', 'g'), '$1 ');
  text = text.replace(new RegExp('([' + SOCIAL_PERSIAN_LETTERS + '])(?=[0-9A-Za-z])', 'g'), '$1 ');
  text = text.replace(/ {2,}/g, ' ');
  text = text.replace(new RegExp('(^|[^' + SOCIAL_PERSIAN_LETTERS + '])(می|نمی)(?=[' + SOCIAL_PERSIAN_LETTERS + '])', 'g'), '$1$2‌');
  text = text.replace(new RegExp('([' + SOCIAL_PERSIAN_LETTERS + '])(ها|های|هایی|تر|ترین)(?=$|[\\s،؛.؟!…:])', 'g'), '$1‌$2');
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function mergeDistinctSocialText(values) {
  const unique = [];
  for (const raw of values) {
    const value = normalizeSocialProse(raw);
    if (!value || value === '—') continue;
    const match = unique.findIndex(existing => existing === value || existing.includes(value) || value.includes(existing));
    if (match >= 0) {
      if (value.length > unique[match].length) unique[match] = value;
    } else unique.push(value);
  }
  return unique.join('\n\n');
}

function categoryHashtags(raw) {
  const category = normalizeSocialProse(String(raw || '').replace(/^[۰-۹٠-٩0-9]+[.．٫]\s*/, '').split('|')[0]);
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

function audienceLabel(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim() === '—') return '';
  const value = normalizeSocialProse(raw).toLocaleLowerCase('fa-IR');
  if (/بدون|ندارد|فاقد|no audience|without/.test(value)) return 'بدون تماشاگر';
  if (/با تماشاگر|تماشاگر دارد|دارای تماشاگر|حضور تماشاگر|با حضور|audience|with audience/.test(value) || /^با\s/.test(value)) return 'با تماشاگر';
  return '';
}

/** Build only the approved archive fields for a single-programme social post. */
/** Build the approved programme and decor fields for a single-programme Bale post. */
export function buildArchiveSocialCaption(show, options = {}) {
  const maxLength = Number.isFinite(options.maxLength) ? Math.max(256, options.maxLength) : 3900;
  const title = normalizeSocialProse(show.name);
  const about = normalizeSocialProse(show.descriptionFa);
  const decorSummary = normalizeSocialProse(show.summary);
  const capacity = normalizeSocialProse(show.operational_capacity ?? show.operationalCapacity);
  const year = normalizeSocialProse(show.release_year ?? show.releaseYear);
  const network = normalizeSocialProse(show.source);
  const audience = audienceLabel(show.viewers);
  const characteristics = [
    ['اندازه استودیو', show.size], ['سبک دکور', show.style],
    ['نورپردازی', show.lighting], ['چیدمان صحنه', show.layout], ['جلوه‌های صحنه', show.effects],
  ].flatMap(([label, raw]) => {
    const value = normalizeSocialProse(raw);
    return value ? [label + ': ' + value] : [];
  });
  if (audience) characteristics.unshift('حضور تماشاگر: ' + audience);
  const hashtags = [...new Set([...categoryHashtags(show.category), '#بانک_رسانه', '#برنامه_تلویزیونی'])];
  const blocks = [];
  let aboutIndex = -1;
  let decorIndex = -1;
  if (title) blocks.push('🎬 ' + title);
  if (about) { aboutIndex = blocks.length; blocks.push('📝 توضیحات برنامه:\n' + about); }
  if (year || network) blocks.push('📺 اطلاعات تولید: ' + [year ? 'سال تولید: ' + year : '', network ? 'شبکه: ' + network : ''].filter(Boolean).join(' | '));
  if (capacity) blocks.push('🏢 ظرفیت بهره‌برداری: ' + capacity);
  if (decorSummary) { decorIndex = blocks.length; blocks.push('🎨 خلاصه دکور: ' + decorSummary); }
  if (characteristics.length) blocks.push('✨ ویژگی‌های خاص دکور:\n' + characteristics.map(value => '• ' + value).join('\n'));
  if (hashtags.length) blocks.push(hashtags.join(' '));
  blocks.push('📺 برای مشاهده اطلاعات و جزئیات بیشتر این برنامه، به بانک رسانه مراجعه کنید.');
  const fit = (value, budget) => {
    if (value.length <= budget) return value;
    const window = value.slice(0, Math.max(0, budget - 1));
    let cut = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'));
    if (cut < Math.floor(budget * 0.4)) cut = window.length;
    return window.slice(0, cut).trimEnd() + '…';
  };
  let text = blocks.join('\n\n').trim();
  if (text.length > maxLength && aboutIndex >= 0) {
    const fixed = text.length - about.length;
    blocks[aboutIndex] = '📝 توضیحات برنامه:\n' + fit(about, maxLength - fixed - 1);
    text = blocks.join('\n\n').trim();
  }
  if (text.length > maxLength && decorIndex >= 0) {
    const fixed = text.length - decorSummary.length;
    blocks[decorIndex] = '🎨 خلاصه دکور: ' + fit(decorSummary, maxLength - fixed - 1);
    text = blocks.join('\n\n').trim();
  }
  return text;
}