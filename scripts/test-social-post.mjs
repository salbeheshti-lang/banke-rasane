import assert from 'node:assert/strict';
import { buildArchiveSocialCaption, normalizeSocialProse } from '../mini-services/api-service/social-post-text.mjs';
assert.equal(normalizeSocialProse('برنامه،تلویزیونی 2004پخش میشود'), 'برنامه، تلویزیونی 2004 پخش می‌شود');
const caption = buildArchiveSocialCaption({
  name:'برنامه آزمایشی', category:'تاک‌شوی تخصصی و سبک زندگی',
  descriptionFa:'این برنامه درباره گفت‌وگو با مهمانان است.',
  summary:'استودیویی با چیدمان چندبخشی و نورپردازی کنترل‌شده.',
  socialPost:'این متن تکمیلی نباید منتشر شود.',
  operational_capacity:'قابلیت پخش روزانه و تولید چند قسمت در هفته.',
  release_year:'۲۰۲۵', source:'شبکه دو', viewers:'با تماشاگر',
  style:'مدرن', size:'بزرگ/لوکس', lighting:'ترکیبی', effects:'ترکیبی', layout:'چندبخشی',
  elements:'نادیده گرفته شود', materials:'نادیده گرفته شود', colors:'نادیده گرفته شود',
  imdb:'https://www.imdb.com/title/tt1234567/', wikipedia:'https://fa.wikipedia.org/wiki/Test', tags:['نامرتبط'],
});
for (const required of ['🎬 برنامه آزمایشی','📝 توضیحات برنامه:','این برنامه درباره گفت‌وگو با مهمانان است.',
  '📺 اطلاعات تولید: سال تولید: ۲۰۲۵ | شبکه: شبکه دو','🏢 ظرفیت بهره‌برداری: قابلیت پخش روزانه و تولید چند قسمت در هفته.',
  '🎨 خلاصه دکور: استودیویی با چیدمان چندبخشی و نورپردازی کنترل‌شده.','✨ ویژگی‌های خاص دکور:',
  'حضور تماشاگر: با تماشاگر','اندازه استودیو: بزرگ/لوکس','سبک دکور: مدرن','نورپردازی: ترکیبی',
  'چیدمان صحنه: چندبخشی','جلوه‌های صحنه: ترکیبی','#تاک_شو','#گفتگو'])
  assert(caption.includes(required), 'caption must include: '+required);
for (const forbidden of ['دسته‌بندی','توضیح تکمیلی انتشار','این متن تکمیلی نباید منتشر شود','مواد و مصالح','رنگ‌آمیزی',
  'نادیده گرفته شود','IMDb','ویکی‌پدیا','https://','#نامرتبط','وضعیت دکور:'])
  assert(!caption.includes(forbidden), 'caption must omit: '+forbidden);
assert(caption.includes('\n\n') && !caption.includes('\\n'));
const approvedOrder = [
  '🎬 برنامه آزمایشی',
  '📝 توضیحات برنامه:',
  '📺 اطلاعات تولید:',
  '🏢 ظرفیت بهره‌برداری:',
  '🎨 خلاصه دکور:',
  '✨ ویژگی‌های خاص دکور:',
];
const orderedPositions = approvedOrder.map(section => caption.indexOf(section));
assert(orderedPositions.every(position => position >= 0), 'all approved Bale sections must be present');
assert(orderedPositions.every((position, index) => index === 0 || position > orderedPositions[index - 1]),
  'Bale caption sections must keep the approved order: title, programme description, production, capacity, decor summary, decor characteristics');

const noAudience=buildArchiveSocialCaption({name:'برنامه دیگر',descriptionFa:'شرح برنامه.',summary:'خلاصه دکور.'});
assert(!noAudience.includes('تماشاگر') && !noAudience.includes('ویژگی‌های خاص دکور'));
const longCaption=buildArchiveSocialCaption({name:'برنامه طولانی',descriptionFa:'توضیح کامل برنامه '.repeat(450),
  summary:'خلاصه مستند دکور '.repeat(200),operational_capacity:'ظرفیت کامل',release_year:'۲۰۲۴',source:'شبکه سه',viewers:'بدون تماشاگر'});
assert(longCaption.length<=3900 && longCaption.includes('ظرفیت کامل') && longCaption.includes('۲۰۲۴') && longCaption.includes('شبکه سه'));
assert(longCaption.includes('خلاصه دکور:') && longCaption.includes('بدون تماشاگر') && longCaption.endsWith('به بانک رسانه مراجعه کنید.'));
console.log('PASS approved Bale caption order, separate programme/decor summaries, optional characteristics, Persian spacing and one-post limit.');
