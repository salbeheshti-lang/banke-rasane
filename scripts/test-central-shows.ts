import assert from 'node:assert/strict';
import { centralShowChangedFields, centralShowRevisionColumn, serializeCentralShow } from '../src/lib/central-shows';

const result = serializeCentralShow({
  num: 2048,
  name: 'برنامه آزمایشی',
  category: 'مستند',
  operationalCapacity: 'دو دوربین',
  programAnalysis: 'تحلیل ساختاری',
  programImages: ['https://example.invalid/program.jpg'],
  images: ['https://example.invalid/cover.jpg'],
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
  decorDescription: 'گزارش تفصیلی دکور',
  decorSources: [{ title: 'منبع', url: 'https://example.invalid/decor', excerpt: 'شرح', sourceType: 'specialist-decor-archive', seasonLabel: '' }],
  spaceType: 'استودیویی',
  colorMood: 'گرم',
});
assert.ok(result, 'valid show payload should serialize');
assert.equal(result.num, 2048);
assert.equal(result.object.operational_capacity, 'دو دوربین');
assert.equal(result.object.program_analysis, 'تحلیل ساختاری');
assert.equal(result.object.program_images, JSON.stringify(['https://example.invalid/program.jpg']));
assert.equal(result.object.images, JSON.stringify(['https://example.invalid/cover.jpg']));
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
assert.equal(result.object.decor_description, 'گزارش تفصیلی دکور');
assert.equal(result.object.decor_sources, JSON.stringify([{ title: 'منبع', url: 'https://example.invalid/decor', excerpt: 'شرح', sourceType: 'specialist-decor-archive', seasonLabel: '' }]));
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
assert.equal(centralShowRevisionColumn('password'), null);
assert.equal(centralShowRevisionColumn('imageKey'), null);

console.log('Central D1 show serialization and change tracking passed.');
