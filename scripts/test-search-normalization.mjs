import assert from 'node:assert/strict';
import { normalizeArchiveSearchText } from '../src/lib/search-normalization.ts';

assert.equal(normalizeArchiveSearchText(' كِتاب يَاباني '), 'کتاب یابانی');
assert.equal(normalizeArchiveSearchText('می‌شود'), 'میشود');
assert.equal(normalizeArchiveSearchText('  برنامه   تلویزیونی  '), 'برنامه تلویزیونی');
assert.equal(normalizeArchiveSearchText('۱۲۳۴۵۶۷۸۹۰'), '1234567890');
assert.equal(normalizeArchiveSearchText('١٢٣٤٥٦٧٨٩٠'), '1234567890');
assert.equal(normalizeArchiveSearchText('آینده'), 'اینده');
assert.ok(normalizeArchiveSearchText('توضیحات برنامه').includes(normalizeArchiveSearchText('توضیحات')));
console.log('PASS Persian/Arabic spelling, ZWNJ, diacritics, whitespace and digit normalization for archive search.');
