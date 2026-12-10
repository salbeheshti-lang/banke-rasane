import assert from 'node:assert/strict';
import { centralShowChangedFields, serializeCentralShow } from '../src/lib/central-shows.ts';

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
});
assert.ok(result, 'valid show payload should serialize');
assert.equal(result.num, 2048);
assert.equal(result.object.operational_capacity, 'دو دوربین');
assert.equal(result.object.program_analysis, 'تحلیل ساختاری');
assert.equal(result.object.program_images, JSON.stringify(['https://example.invalid/program.jpg']));
assert.equal(result.object.images, JSON.stringify(['https://example.invalid/cover.jpg']));
assert.equal(result.object.is_film, 1);
assert.equal(result.object.decor_included, 0);
assert.equal(result.object.program_logo_index, -1);

const changed = centralShowChangedFields(
  { num: 2048, name: 'قدیم', category: 'مستند', operational_capacity: '' },
  result.object,
);
assert.ok(changed.includes('name'));
assert.ok(changed.includes('operationalCapacity'));
assert.equal(serializeCentralShow({ num: 0, name: 'نامعتبر' }), null);
assert.equal(serializeCentralShow({ num: 2, name: ' ' }), null);

console.log('Central D1 show serialization and change tracking passed.');
