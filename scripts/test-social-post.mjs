import assert from 'node:assert/strict';
import { buildArchiveSocialCaption, normalizeSocialProse } from '../mini-services/api-service/social-post-text.mjs';

const normalized = normalizeSocialProse('برنامه،تلویزیونی 2004پخش میشود');
assert.equal(normalized, 'برنامه، تلویزیونی 2004 پخش می‌شود', 'Persian punctuation, glued Latin/digits and ZWNJ must be repaired');

const caption = buildArchiveSocialCaption({
  name: 'برنامه آزمایشی',
  category: 'تاک‌شوی تخصصی و سبک زندگی',
  country: 'ایران',
  format: 'گفت‌وگوی استودیویی با ساختار مجله‌ای',
  descriptionFa: 'این برنامه درباره گفت‌وگو با مهمانان است.',
  summary: 'در این برنامه موضوعات فرهنگی و اجتماعی بررسی می‌شود.',
  socialPost: 'این متن تکمیلی نباید منتشر شود.',
  operational_capacity: 'قابلیت پخش روزانه و تولید چند قسمت در هفته.',
  release_year: '۲۰۲۵',
  source: 'شبکه دو',
  viewers: 'با تماشاگر',
  style: 'مدرن',
  effects: 'جلوه‌های ترکیبی',
  imdb: 'https://www.imdb.com/title/tt1234567/',
  wikipedia: 'https://fa.wikipedia.org/wiki/Test',
  youtube: 'https://youtube.com/watch?v=test',
  tags: ['نامرتبط'],
});

for (const required of [
  '🎬 برنامه آزمایشی',
  '📝 توضیحات برنامه',
  'این برنامه درباره گفت‌وگو با مهمانان است.',
  'در این برنامه موضوعات فرهنگی و اجتماعی بررسی می‌شود.',
  '📊 ظرفیت بهره‌برداری: قابلیت پخش روزانه و تولید چند قسمت در هفته.',
  '📅 سال ساخت: ۲۰۲۵',
  '📡 شبکه: شبکه دو',
  '🎨 وضعیت دکور: با تماشاگر',
  '#تاک_شو',
  '#گفتگو',
  '#بانک_رسانه',
  '#برنامه_تلویزیونی',
  'به بانک رسانه مراجعه کنید.',
]) assert(caption.includes(required), 'caption must include: ' + required);

for (const forbidden of [
  'ایران',
  'دسته‌بندی',
  'توضیح تکمیلی انتشار',
  'این متن تکمیلی نباید منتشر شود',
  'جلوه‌های ترکیبی',
  'ویژگی‌های دکور و صحنه',
  'IMDb',
  'ویکی‌پدیا',
  'YouTube',
  'https://',
  '#نامرتبط',
]) assert(!caption.includes(forbidden), 'caption must omit: ' + forbidden);

assert(caption.includes('\\n\\n'), 'caption sections must be separated by real paragraph breaks');
assert(!caption.includes('\\\\n'), 'caption must not contain literal backslash-n separators');

const competitionCaption = buildArchiveSocialCaption({
  name: 'مسابقه آزمایشی',
  category: 'مسابقه',
  descriptionFa: 'شرح مسابقه.',
});
assert(competitionCaption.includes('#مسابقه #برنامه_رقابتی'), 'competition programmes must receive competition-specific hashtags');
assert(!competitionCaption.includes('#تاک_شو'), 'competition programmes must not receive talk-show hashtags');

const noAudienceCaption = buildArchiveSocialCaption({
  name: 'مستند آزمایشی',
  category: 'مستند',
  descriptionFa: 'شرح مستند.',
  viewers: 'بدون تماشاگر',
});
assert(noAudienceCaption.includes('🎨 وضعیت دکور: بدون تماشاگر'), 'audience absence must be stated when recorded');
const unknownAudienceCaption = buildArchiveSocialCaption({
  name: 'برنامه دیگر',
  category: 'سرگرمی',
  descriptionFa: 'شرح برنامه.',
  viewers: '',
});
assert(!unknownAudienceCaption.includes('وضعیت دکور'), 'empty audience data must be omitted');

const longDescription = 'توضیح کامل برنامه '.repeat(450);
const longCaption = buildArchiveSocialCaption({
  name: 'برنامه طولانی',
  category: 'مسابقه',
  descriptionFa: longDescription,
  operational_capacity: 'ظرفیت کامل',
  release_year: '۲۰۲۴',
  source: 'شبکه سه',
});
assert(longCaption.length <= 3900, 'long descriptions must fit the single-post length');
assert(longCaption.includes('ظرفیت کامل') && longCaption.includes('۲۰۲۴') && longCaption.includes('شبکه سه'),
  'shortening the description must preserve required metadata');
assert(longCaption.endsWith('به بانک رسانه مراجعه کنید.'), 'CTA must remain the final caption section');

console.log('PASS approved Bale caption fields, category hashtags, optional audience, Persian spacing and single-post limit.');
