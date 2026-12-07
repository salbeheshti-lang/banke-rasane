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

/** Build the complete programme caption. Never shortens or splits the post. */
export function buildArchiveSocialCaption(show) {
  const title = normalizeSocialProse(show.name);
  const category = normalizeSocialProse(String(show.category || '').replace(/^[۰-۹0-9]+\\.\\s*/, '').split('|').map(value => value.trim()).filter(Boolean)[0] || '');
  const country = normalizeSocialProse(show.country);
  const about = mergeDistinctSocialText([show.descriptionFa, show.summary]);
  const customPost = normalizeSocialProse(show.socialPost);
  const capacity = normalizeSocialProse(show.operational_capacity);
  const specs = [
    ['سبک دکور', show.style], ['اندازهٔ استودیو', show.size], ['تماشاگر', show.viewers],
    ['جلوه‌ها', show.effects], ['چیدمان', show.layout], ['نورپردازی', show.lighting],
    ['عناصر دکور', show.elements], ['مواد', show.materials], ['رنگ‌آمیزی', show.colors],
  ].filter(([, value]) => typeof value === 'string' && value.trim() && value.trim() !== '—')
    .map(([label, value]) => '• ' + label + ': ' + normalizeSocialProse(value));
  let tags = [];
  try { tags = Array.isArray(show.tags) ? show.tags : JSON.parse(show.tags || '[]'); } catch {}
  const tagLine = Array.isArray(tags)
    ? tags.filter(value => typeof value === 'string' && value.trim()).map(value => '#' + value.trim().replace(/^#/, '')).join(' ')
    : '';
  const links = [['منبع', show.source], ['IMDb', show.imdb], ['ویکی‌پدیا', show.wikipedia], ['YouTube', show.youtube]]
    .filter(([, value]) => typeof value === 'string' && value.trim() && value.trim() !== '—')
    .map(([label, value]) => '• ' + label + ': ' + String(value).trim());
  const blocks = [];
  if (title) blocks.push('🎬 ' + title);
  const meta = [category ? '🗂 دسته‌بندی: ' + category : '', country ? '🌍 کشور: ' + country : ''].filter(Boolean);
  if (meta.length) blocks.push(meta.join(' | '));
  if (about) blocks.push('📝 معرفی و توضیحات برنامه\n' + about);
  if (customPost && customPost !== about && (!about || (!about.includes(customPost) && !customPost.includes(about)))) {
    blocks.push('✍️ توضیح تکمیلی انتشار\n' + customPost);
  }
  if (capacity) blocks.push('⚙️ ظرفیت بهره‌برداری\n' + capacity);
  if (specs.length) blocks.push('🎨 ویژگی‌های دکور و صحنه\n' + specs.join('\n'));
  if (tagLine) blocks.push('🔖 ' + tagLine);
  if (links.length) blocks.push('🔗 منابع\n' + links.join('\n'));
  blocks.push('#بانک_رسانه #برنامه_تلویزیونی');
  return blocks.join('\n\n').trim();
}
