import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { translateFieldsWithFallback, translateFieldsWithM2M100 } from '../src/lib/translation-pipeline.ts';
import { applyTelevisionGlossary } from '../src/lib/translation-fallback.ts';

assert.equal(applyTelevisionGlossary('Running', 'در حال دویدن'), 'در حال پخش', 'standalone TV status Running means currently airing');

const translationFallbackSource = readFileSync(new URL('../src/lib/translation-fallback.ts', import.meta.url), 'utf8');
assert.ok(translationFallbackSource.includes('function splitForGoogle(value: string, maxLength = 850)'), 'Google translation splits long fields into bounded chunks');

const fields = { summary: 'A new way of living', descriptionFa: 'Satirical newscaster Stephen Colbert', category: 'A talk show', mixed: 'برنامه The Talk airs on weekdays' };
let fallbackCalls = 0;
let forbiddenMyMemoryCalls = 0;
let googleCalls = 0;
const result = await translateFieldsWithFallback(
  fields,
  async () => { fallbackCalls += 1; return { summary: 'نباید استفاده شود' }; },
  async () => { forbiddenMyMemoryCalls += 1; return 'نباید استفاده شود'; },
  async (value) => {
    googleCalls += 1;
    if (value === 'A new way of living') return 'شیوه‌ای نو برای زندگی';
    if (value === 'Satirical newscaster Stephen Colbert') return 'استیون کولبر، مجری خبر طنزپرداز';
    if (value === 'A talk show') return 'تاک‌شو';
    if (value === 'برنامه The Talk airs on weekdays') return 'برنامه The Talk در روز‌های کاری هفته پخش می‌شود';
    return null;
  },
);
assert.equal(result.translations.summary, 'شیوه‌ای نو برای زندگی');
assert.equal(result.translations.descriptionFa, 'استیون کولبر، مجری خبر طنزپرداز');
assert.equal(result.translations.category, 'تاک‌شو');
assert.equal(result.translations.mixed, 'برنامه The Talk در روز‌های کاری هفته پخش می‌شود');
assert.equal(result.engine, 'google-gtx');
assert.equal(result.serviceError, false);
assert.equal(result.translatedCount, 4);
assert.equal(fallbackCalls, 0, 'Workers AI is used only when Google fails');
assert.equal(forbiddenMyMemoryCalls, 0, 'MyMemory must never be called');
assert.equal(googleCalls, 4);

const alreadyPersian = await translateFieldsWithFallback(
  { summary: 'این متن از قبل فارسی است' },
  async () => { throw new Error('Workers AI must not be called for Persian-only text'); },
  async () => null,
  async () => { throw new Error('Google must not be called for Persian-only text'); },
);
assert.equal(alreadyPersian.translations.summary, 'این متن از قبل فارسی است');
assert.equal(alreadyPersian.translatedCount, 0);
assert.equal(alreadyPersian.serviceError, false);

const recovered = await translateFieldsWithFallback(
  { summary: 'No translation service available', decorSummary: 'A warm wooden studio set' },
  async () => { throw new Error('Workers AI must not be used by the free translation route'); },
  async () => null,
  async () => null,
);
assert.equal(recovered.translations.summary, 'No translation service available');
assert.equal(recovered.translations.decorSummary, 'A warm wooden studio set');
assert.equal(recovered.serviceError, true);
assert.equal(recovered.engine, 'none');
assert.equal(recovered.translatedCount, 0);
assert.equal(recovered.warnings.length, 2);

const partial = await translateFieldsWithFallback(
  { summary: 'Google succeeds', decorSummary: 'Google fails here' },
  async () => { throw new Error('Workers AI must not be used as a translation fallback'); },
  async () => null,
  async (value) => value === 'Google succeeds' ? 'گوگل موفق شد' : null,
);
assert.equal(partial.translations.summary, 'گوگل موفق شد');
assert.equal(partial.translations.decorSummary, 'Google fails here');
assert.equal(partial.engine, 'google-gtx');
assert.equal(partial.serviceError, true);
assert.equal(partial.warnings.length, 1);

const failed = await translateFieldsWithFallback(
  { summary: 'No translation service available' },
  async () => null,
  async () => null,
  async () => null,
);
assert.equal(failed.translations.summary, 'No translation service available');
assert.equal(failed.serviceError, true);
assert.equal(failed.engine, 'none');
assert.equal(failed.warnings.length, 1);

let m2mCalls = 0;
const m2mTranslated = await translateFieldsWithM2M100(
  { excerpt: 'A detailed studio set with warm lighting. '.repeat(80) },
  { run: async (model, input) => {
    assert.equal(model, '@cf/meta/m2m100-1.2b');
    assert.equal(input.source_lang, 'en');
    assert.equal(input.target_lang, 'fa');
    assert.ok(String(input.text).length <= 1500);
    m2mCalls += 1;
    return { translated_text: 'طراحی استودیو با نورپردازی گرم و جزئیات صحنه' };
  } },
);
assert.ok(m2mCalls >= 2, 'long source text must be translated in bounded chunks');
assert.ok(m2mTranslated?.excerpt.includes('طراحی استودیو'), 'M2M100 translated_text must be accepted');
const mixedPersian = await translateFieldsWithM2M100(
  { summary: 'این برنامه The Talk در روزهای کاری پخش می‌شود' },
  { run: async () => { throw new Error('mixed Persian text must not be sent as English'); } },
);
assert.equal(mixedPersian, null, 'mostly-Persian text with Latin proper nouns must not be mistranslated');

const centralRoute = readFileSync(new URL('../src/app/api/central/v1/translate/route.ts', import.meta.url), 'utf8');
const legacyRoute = readFileSync(new URL('../src/app/api/translate/route.ts', import.meta.url), 'utf8');
const page = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
assert.ok(centralRoute.includes('authenticateCentralRequest') && centralRoute.includes("hasCentralPermission(user, 'edit_shows')"));
assert.ok(centralRoute.includes('translation_rate_buckets') && centralRoute.includes('RETURNING count, reset_at'));
assert.ok(centralRoute.includes('const MAX_FIELD_CHARS = 50000') && legacyRoute.includes('const MAX_FIELD_CHARS = 50000'), 'both translation endpoints accept long descriptions that are chunked by the Google translator');
assert.ok(!page.includes('const oversizedField = Object.entries(translationFields)') && !page.includes('یکی از فیلدها بیش از ۵۰۰۰ نویسه'), 'the translation action does not block a long field before chunked translation');
assert.ok(centralRoute.indexOf('if (body.authorizeOnly === true)') < centralRoute.indexOf('INSERT INTO translation_rate_buckets'), 'authorizeOnly must not consume translation quota');
assert.ok(centralRoute.includes("'name', 'source', 'releaseYear'") && !centralRoute.includes("'country', 'category', 'format'") && !centralRoute.includes("'keyCredits'") && centralRoute.includes('const MAX_FIELDS = 32'), 'only programme name, network and production year are preserved from translation');
assert.ok(centralRoute.includes('translateWithGoogle') && centralRoute.includes('translateFieldsWithFallback') && !centralRoute.includes('translateWithWorkersAi') && !centralRoute.includes('translateFieldsWithM2M100') && !centralRoute.includes('getCloudflareContext'), 'central translation uses the free Google path only and cannot consume Workers AI Neurons');
assert.ok(legacyRoute.includes('translateFieldsWithFallback') && legacyRoute.includes('translateWithGoogle'), 'legacy route retains its server-side translation path');
assert.ok(page.includes("'summary', 'descriptionFa', 'decorSummary', 'decorDescription'") && page.includes("'category', 'country', 'format'") && page.includes("'tags', 'topicTags'") && page.includes("'keyCreditsCast', 'keyCreditsDirectors', 'keyCreditsHosts'") && page.includes('translateWithGoogleFromBrowser') && page.includes('authorizeOnly: true') && page.includes('fallbackResponse.json()'), 'show editor translates all editable text fields except programme/network/year identity');
const centralMetadata = readFileSync(new URL('../src/app/api/central/v1/fetch-show-info/route.ts', import.meta.url), 'utf8');
const legacyMetadata = readFileSync(new URL('../src/app/api/fetch-show-info/route.ts', import.meta.url), 'utf8');
const centralDescriptionTranslator = centralMetadata.slice(
  centralMetadata.indexOf('async function ensurePersianDescription'),
  centralMetadata.indexOf('\n}\n', centralMetadata.indexOf('async function ensurePersianDescription')),
);
const legacyDescriptionTranslator = legacyMetadata.slice(
  legacyMetadata.indexOf('async function ensurePersianDescription'),
  legacyMetadata.indexOf('\n}\n', legacyMetadata.indexOf('async function ensurePersianDescription')),
);
// The central route delegates to the shared Google -> Workers AI pipeline;
// the legacy route still uses Google directly. Assert each route's real contract.
assert.ok(centralDescriptionTranslator.includes('translateDecorFields'));
assert.ok(centralMetadata.includes('translateFieldsWithFallback') && centralMetadata.includes('translateWithGoogle') && !centralMetadata.includes('translateFieldsWithM2M100'), 'decor text shares free Google translation and avoids Workers AI subrequest fan-out');
assert.ok(legacyDescriptionTranslator.includes('translateWithGoogle'));
assert.ok(!centralMetadata.includes('ZAI.create()') && !legacyMetadata.includes('ZAI.create()'));
const optimizerRoute = readFileSync(new URL('../src/app/api/central/v1/optimize-text/route.ts', import.meta.url), 'utf8');
assert.ok(optimizerRoute.includes("String(code) === '3036'") && optimizerRoute.includes("String(code) === '3040'") && optimizerRoute.includes("String(code) === '5035'"), 'optimizer distinguishes documented Cloudflare quota, capacity and paid-plan codes');
assert.ok(!optimizerRoute.includes('3036|4006') && !optimizerRoute.includes('3036|4006|3040'), 'unknown code 4006 must not be mislabeled as exhausted daily quota');
assert.ok(optimizerRoute.includes('errorDetails(error)') && optimizerRoute.includes('unclassified provider response'), 'unknown Workers AI failures retain diagnostic metadata');
const profileAvatar = readFileSync(new URL('../src/app/api/central/v1/profile/avatar/route.ts', import.meta.url), 'utf8');
const apiClient = readFileSync(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
assert.ok(profileAvatar.includes('presignB2') && profileAvatar.includes('verifyB2ObjectSha256'), 'profile photos must be verified in B2');
assert.ok(apiClient.includes("'/profile/avatar'") && apiClient.includes("form.append('file'"), 'central profile update must upload photo bytes to B2 before saving the profile');
console.log('PASS translation pipeline: editable text except programme/network/year identity uses free Google GTX; decor suggestions share the same bounded translator; profile photos use verified B2 media.');
