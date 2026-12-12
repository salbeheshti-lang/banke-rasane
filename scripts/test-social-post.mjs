import assert from 'node:assert/strict';
import { buildArchiveSocialCaption, normalizeSocialProse } from '../mini-services/api-service/social-post-text.mjs';

const normalized = normalizeSocialProse('برنامه،تلویزیونی 2004پخش میشود');
assert.equal(normalized, 'برنامه، تلویزیونی 2004 پخش می‌شود', 'Persian punctuation, glued Latin/digits and ZWNJ must be repaired');

const caption = buildArchiveSocialCaption({
  name: 'برنامه آزمایشی',
  category: 'گفتگو|مصاحبه',
  country: 'ایران',
  format: 'گفت‌وگوی استودیویی با ساختار مجله‌ای',
  descriptionFa: 'این برنامه درباره گفت‌وگو با مهمانان است.',
  summary: 'در این برنامه موضوعات فرهنگی و اجتماعی بررسی می‌شود.',
  socialPost: 'متن تکمیلی ویژه انتشار در شبکه اجتماعی.',
  operational_capacity: 'قابلیت پخش روزانه و تولید چند قسمت در هفته.',
  style: 'مدرن',
  size: 'استودیوی بزرگ',
  viewers: 'با تماشاگر',
  effects: 'نورپردازی پویا',
  layout: 'چیدمان چندبخشی',
  lighting: 'نور گرم',
  elements: 'نمایشگر بزرگ',
  materials: 'چوب و فلز',
  colors: 'سبز و طلایی',
  source: 'وب‌سایت رسمی',
  imdb: 'https://www.imdb.com/title/tt1234567/',
  wikipedia: 'https://fa.wikipedia.org/wiki/Test',
  youtube: 'https://youtube.com/watch?v=test',
  tags: ['فرهنگی', 'گفتگو'],
});

for (const required of [
  'برنامه آزمایشی',
  'این برنامه درباره گفت‌وگو با مهمانان است.',
  'در این برنامه موضوعات فرهنگی و اجتماعی بررسی می‌شود.',
  'متن تکمیلی ویژه انتشار در شبکه اجتماعی.',
  'ظرفیت بهره‌برداری',
  'دسته‌بندی',
  'گفتگو',
  'قابلیت پخش روزانه و تولید چند قسمت در هفته.',
  'ویژگی‌های دکور و صحنه',
  'منبع: وب‌سایت رسمی',
  'IMDb:',
  'ویکی‌پدیا:',
  'YouTube:',
]) assert(caption.includes(required), 'caption must retain: ' + required);
assert(!caption.includes('ساختار برنامه') && !caption.includes('گفت‌وگوی استودیویی با ساختار مجله‌ای'), 'programme format must not be published in place of category');
assert(caption.includes('\n\n'), 'caption sections must be separated by real paragraph breaks');
assert(!caption.includes('\\n'), 'caption must not contain literal backslash-n separators');

const longDescription = 'توضیح کامل برنامه '.repeat(450);
const longCaption = buildArchiveSocialCaption({ name: 'برنامه طولانی', descriptionFa: longDescription, operational_capacity: 'ظرفیت کامل' });
assert(longCaption.length <= 3900, 'long descriptions must be shortened to a readable single-post length');
assert(longCaption.includes('ظرفیت کامل'), 'shortening the description must not remove operating capacity');
assert(longCaption.endsWith('#بانک_رسانه #برنامه_تلویزیونی'), 'long captions must retain their final section and hashtags');

console.log('PASS complete social caption, operational capacity, Persian spacing, and no truncation/splitting.');
