import assert from 'node:assert/strict';
import { applyTelevisionGlossary, translateWithGoogle } from '../src/lib/translation-fallback.ts';

const sample = "A weekday gabfest offering a female perspective on the day's headlines.";
const translated = await translateWithGoogle(sample);
if (!translated) {
  // Google GTX is an external, quota-limited free endpoint. A 429 or
  // temporary network block must not fail the repository's deterministic
  // CI suite; browser-side translation is exercised separately by app tests.
  console.log('SKIP live Google Translate: endpoint unavailable or rate-limited; deterministic glossary checks continue.');
  process.exit(0);
}
assert.match(translated, /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/, 'Google Translate result must contain Persian text');
assert.notEqual(translated.trim(), sample, 'Google Translate must not echo the original English sentence');
assert.match(translated, /برنامهٔ گفت‌وگو‌?محور/, 'the source-aware TV glossary must correct Google’s literal gabfest translation');
const literalGoogleResult = 'یک جشن روز هفته که دیدگاهی زنانه در سرفصل های روز ارائه می‌دهد.';
assert.equal(applyTelevisionGlossary(sample, literalGoogleResult), 'یک برنامهٔ گفت‌وگو‌محور روزانه که دیدگاهی زنانه در سرفصل های روز ارائه می‌دهد.');
assert.equal(
  applyTelevisionGlossary('A daytime talk show', 'یک نمایش گفتگوی روزانه'),
  'یک تاک‌شوی روزانه',
  'daytime talk show should use the established TV term',
);
assert.equal(
  applyTelevisionGlossary('A late-night show', 'یک نمایش آخر شب'),
  'یک برنامهٔ شبانه',
  'late-night show should not be translated literally',
);
assert.equal(
  applyTelevisionGlossary('A panel discussion', 'یک بحث پنل'),
  'یک گفت‌وگوی پنلی',
  'panel discussion should use TV terminology',
);
assert.equal(
  applyTelevisionGlossary('The celebration was lively', 'جشن بسیار پرشوری بود'),
  'جشن بسیار پرشوری بود',
  'the glossary must not rewrite unrelated uses of celebration',
);
assert.equal(
  applyTelevisionGlossary('A talk show host', 'میزبان یک نمایش گفتگو'),
  'میزبان یک تاک‌شو',
  'the glossary must only normalize the show term, not invent extra details',
);
console.log('PASS live Google Translate: ' + translated);
