import assert from 'node:assert/strict';
import { centralShowChangedFields, centralShowRevisionColumn, serializeCentralShow } from '../src/lib/central-shows';
import { centralRowToShow } from '../src/lib/central-d1';

const result = serializeCentralShow({
  num: 2048,
  name: 'برنامه آزمایشی',
  category: 'مستند',
  operationalCapacity: 'دو دوربین',
  programAnalysis: 'تحلیل ساختاری',
  programImages: ['https://example.invalid/program.jpg'],
  images: ['https://example.invalid/cover.jpg'],
  coverImageReference: 'https://example.invalid/decor-cover.jpg',
  isFilm: true,
  decorIncluded: false,
  format: 'تاک‌شو',
  topicTags: ['تاریخی', 'سیاسی'],
  purposeTags: ['آموزشی'],
  featureTags: ['پخش زنده', 'رصد عمیق'],
  releaseYear: '۲۰۲۵',
  runtime: '۴۵ دقیقه',
  broadcastStatus: 'پایان‌یافته',
  keyCredits: { cast: ['بازیگر الف'], directors: ['کارگردان ب'], hosts: ['مجری ج'] },
  decorSummary: 'خلاصه مستند دکور برنامه',
  decorDescription: 'شرح تفصیلی مستند طراحی صحنه',
  decorSources: [{ title: 'آرشیو طراح صحنه', url: 'https://example.com/set-design', sourceType: 'specialist-archive', seasonLabel: 'فصل اول' }],
  spaceType: 'استودیویی',
  colorMood: 'گرم',
});
assert.ok(result, 'valid show payload should serialize');
assert.equal(result.num, 2048);
assert.equal(result.object.operational_capacity, 'دو دوربین');

const normalizedCategory = serializeCentralShow({ num: 2049, name: 'برنامه با دسته‌بندی پاک‌سازی‌شده', category: '۱۳. تاک‌شوی تخصصی و سبک زندگی | ۳. تاک‌شوی مصاحبه‌محور' });
assert.equal(normalizedCategory?.object.category, 'تاک‌شوی تخصصی و سبک زندگی | تاک‌شوی مصاحبه‌محور');
const manualCategory = serializeCentralShow({ num: 2050, name: 'برنامه دستی', category: 'جاسوسی' });
assert.equal(manualCategory?.object.category, 'جاسوسی', 'unprefixed manual categories must remain unchanged');
assert.equal(result.object.program_analysis, 'تحلیل ساختاری');
assert.equal(result.object.program_images, JSON.stringify(['https://example.invalid/program.jpg']));
assert.equal(result.object.images, JSON.stringify(['https://example.invalid/cover.jpg']));
assert.equal(result.object.cover_image, 'https://example.invalid/decor-cover.jpg');
assert.equal(result.object.is_film, 1);
assert.equal(result.object.format, 'تاک‌شو');
assert.equal(result.object.topic_tags, JSON.stringify(['تاریخی', 'سیاسی']));
assert.equal(result.object.purpose_tags, JSON.stringify(['آموزشی']));
assert.equal(result.object.feature_tags, JSON.stringify(['پخش زنده', 'رصد عمیق']));
assert.equal(result.object.decor_included, 0);
assert.equal(result.object.program_logo_index, -1);
assert.equal(result.object.release_year, '۲۰۲۵');
assert.equal(result.object.runtime, '۴۵ دقیقه');
assert.equal(result.object.broadcast_status, 'پایان‌یافته');
assert.equal(result.object.key_credits, JSON.stringify({ cast: ['بازیگر الف'], directors: ['کارگردان ب'], hosts: ['مجری ج'] }));
assert.equal(result.object.decor_summary, 'خلاصه مستند دکور برنامه');
assert.equal(result.object.decor_description, 'شرح تفصیلی مستند طراحی صحنه');
assert.equal(result.object.decor_sources, JSON.stringify([{ title: 'آرشیو طراح صحنه', url: 'https://example.com/set-design', sourceType: 'specialist-archive', seasonLabel: 'فصل اول' }]));
assert.equal(result.object.space_type, 'استودیویی');
assert.equal(result.object.color_mood, 'گرم');

const changed = centralShowChangedFields(
  { num: 2048, name: 'قدیم', category: 'مستند', operational_capacity: '' },
  result.object,
);
assert.ok(changed.includes('name'));
assert.ok(changed.includes('operationalCapacity'));
assert.ok(changed.includes('format'));
assert.ok(changed.includes('topicTags'));
assert.ok(changed.includes('purposeTags'));
assert.ok(changed.includes('featureTags'));
assert.ok(changed.includes('releaseYear'));
assert.ok(changed.includes('runtime'));
assert.ok(changed.includes('broadcastStatus'));
assert.ok(changed.includes('keyCredits'));
assert.ok(changed.includes('decorSummary'));
assert.ok(changed.includes('decorDescription'));
assert.ok(changed.includes('decorSources'));
assert.ok(changed.includes('spaceType'));
assert.ok(changed.includes('colorMood'));
assert.ok(changed.includes('coverImageReference'));
assert.equal(serializeCentralShow({ num: 0, name: 'نامعتبر' }), null);
assert.equal(serializeCentralShow({ num: 2, name: ' ' }), null);
assert.equal(centralShowRevisionColumn('operationalCapacity'), 'operational_capacity');
assert.equal(centralShowRevisionColumn('programImages'), 'program_images');
assert.equal(centralShowRevisionColumn('isFilm'), 'is_film');
assert.equal(centralShowRevisionColumn('decorIncluded'), 'decor_included');
assert.equal(centralShowRevisionColumn('format'), 'format');
assert.equal(centralShowRevisionColumn('topicTags'), 'topic_tags');
assert.equal(centralShowRevisionColumn('purposeTags'), 'purpose_tags');
assert.equal(centralShowRevisionColumn('featureTags'), 'feature_tags');
assert.equal(centralShowRevisionColumn('images'), 'images');
assert.equal(centralShowRevisionColumn('releaseYear'), 'release_year');
assert.equal(centralShowRevisionColumn('runtime'), 'runtime');
assert.equal(centralShowRevisionColumn('broadcastStatus'), 'broadcast_status');
assert.equal(centralShowRevisionColumn('keyCredits'), 'key_credits');
assert.equal(centralShowRevisionColumn('decorSummary'), 'decor_summary');
assert.equal(centralShowRevisionColumn('decorDescription'), 'decor_description');
assert.equal(centralShowRevisionColumn('decorSources'), 'decor_sources');
assert.equal(centralShowRevisionColumn('spaceType'), 'space_type');
assert.equal(centralShowRevisionColumn('colorMood'), 'color_mood');
assert.equal(centralShowRevisionColumn('coverImageReference'), 'cover_image');
assert.equal(centralShowRevisionColumn('password'), null);
assert.equal(centralShowRevisionColumn('imageKey'), null);

const hydrated = centralRowToShow({
  num: 2048,
  name: 'برنامه آزمایشی',
  category: 'مستند',
  size: 'بزرگ/لوکس',
  viewers: 'بدون تماشاگر',
  space_type: 'استودیویی',
  style: 'مدرن',
  color_mood: 'گرم',
  lighting: 'ترکیبی',
  effects: 'نور و لیزر',
  decor_summary: 'خلاصه مستند دکور برنامه',
  decor_description: 'شرح تفصیلی مستند طراحی صحنه',
  decor_sources: JSON.stringify([{ title: 'آرشیو طراح صحنه', url: 'https://example.com/set-design', sourceType: 'specialist-archive', seasonLabel: 'فصل اول' }]),
  cover_image: 'https://example.invalid/decor-cover.jpg',
});
assert.equal(hydrated.category, 'مستند');
assert.equal(centralRowToShow({ num: 2049, name: 'برنامه', category: '۱۳. تاک‌شوی تخصصی و سبک زندگی' }).category, 'تاک‌شوی تخصصی و سبک زندگی');
assert.equal(hydrated.spaceType, 'استودیویی');
assert.equal(hydrated.colorMood, 'گرم');
assert.equal(hydrated.coverImageReference, 'https://example.invalid/decor-cover.jpg');
assert.equal(hydrated.decorSummary, 'خلاصه مستند دکور برنامه');
assert.equal(hydrated.decorDescription, 'شرح تفصیلی مستند طراحی صحنه');
assert.deepEqual(hydrated.decorSources, [{ title: 'آرشیو طراح صحنه', url: 'https://example.com/set-design', sourceType: 'specialist-archive', seasonLabel: 'فصل اول' }]);

console.log('Central D1 show serialization and change tracking passed.');
