import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { translateFieldsWithFallback } from '../src/lib/translation-pipeline.ts';

const fields = { summary: 'A new way of living', descriptionFa: 'Satirical newscaster Stephen Colbert', category: 'A talk show', mixed: 'برنامه The Talk airs on weekdays' };
let forbiddenModelCalls = 0;
let forbiddenMyMemoryCalls = 0;
let googleCalls = 0;
const result = await translateFieldsWithFallback(
  fields,
  async () => { forbiddenModelCalls += 1; return { summary: 'نباید استفاده شود' }; },
  async () => { forbiddenMyMemoryCalls += 1; return 'نباید استفاده شود'; },
  async (value) => {
    googleCalls += 1;
    if (value === 'A new way of living') return 'شیوه‌ای نو برای زندگی';
    if (value === 'Satirical newscaster Stephen Colbert') return 'استیون کولبر، مجری خبر طنزپرداز';
    if (value === 'A talk show') return 'تاک‌شو';
    if (value === 'برنامه The Talk airs on weekdays') return 'برنامه The Talk در روزهای کاری هفته پخش می‌شود';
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
assert.equal(forbiddenModelCalls, 0, 'non-Google AI providers must never be called');
assert.equal(forbiddenMyMemoryCalls, 0, 'MyMemory must never be called');
assert.equal(googleCalls, 4);

const alreadyPersian = await translateFieldsWithFallback({ summary: 'این متن از قبل فارسی است' }, async () => null, async () => null, async () => { throw new Error('Google must not be called for Persian-only text'); });
assert.equal(alreadyPersian.translations.summary, 'این متن از قبل فارسی است');
assert.equal(alreadyPersian.translatedCount, 0);
assert.equal(alreadyPersian.serviceError, false);

const failed = await translateFieldsWithFallback(
  { summary: 'No translation service available' },
  async () => { forbiddenModelCalls += 1; return { summary: 'ترجمهٔ غیرگوگلی' }; },
  async () => { forbiddenMyMemoryCalls += 1; return 'ترجمهٔ غیرگوگلی'; },
  async () => null,
);
assert.equal(failed.translations.summary, 'No translation service available');
assert.equal(failed.serviceError, true);
assert.equal(failed.engine, 'none');
assert.equal(failed.warnings.length, 1);
assert.equal(forbiddenModelCalls, 0);
assert.equal(forbiddenMyMemoryCalls, 0);

const centralRoute = readFileSync(new URL('../src/app/api/central/v1/translate/route.ts', import.meta.url), 'utf8');
const legacyRoute = readFileSync(new URL('../src/app/api/translate/route.ts', import.meta.url), 'utf8');
const page = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
const googleTransport = readFileSync(new URL('../src/lib/translation-fallback.ts', import.meta.url), 'utf8');
const decorOptimizer = readFileSync(new URL('../src/app/api/central/v1/optimize-decor-text/route.ts', import.meta.url), 'utf8');
const programmeOptimizer = readFileSync(new URL('../src/app/api/central/v1/optimize-program-text/route.ts', import.meta.url), 'utf8');
assert.ok(decorOptimizer.includes("aiSettings.optimizationProvider || 'auto'") && programmeOptimizer.includes("aiSettings.optimizationProvider || 'auto'"), 'decor and programme text optimization read the same configured optimization provider/key');
assert.ok(decorOptimizer.includes("const providerOrder = selectedProvider === 'auto'") && programmeOptimizer.includes("const providerOrder = selectedProvider === 'auto'"), 'decor and programme optimization use the same provider fallback order');
for (const route of [decorOptimizer, programmeOptimizer]) {
  assert.ok(route.includes("user.role !== 'manager'") && route.includes("hasCentralPermission(user, 'edit_shows')"), 'manager and authorized admin share the same optimization permission');
}
assert.ok(centralRoute.includes('authenticateCentralRequest') && centralRoute.includes("hasCentralPermission(user, 'edit_shows')"));
assert.ok(centralRoute.includes('translation_rate_buckets') && centralRoute.includes('RETURNING count, reset_at'));
assert.ok(centralRoute.includes('translateWithGoogle') && centralRoute.includes('authorizeOnly'), 'central route authenticates browser translation preflight');
assert.ok(centralRoute.indexOf('if (body.authorizeOnly === true)') < centralRoute.indexOf('translation_rate_buckets'), 'authorization preflight does not consume the per-user translation quota');
assert.ok(legacyRoute.includes('authorizeOnly'), 'legacy route authenticates and rate-limits browser translation preflight');
assert.ok(page.includes('translateWithGoogleFromBrowser') && page.includes('authorizeOnly: true'), 'show editor uses authenticated preflight then translates in the user browser');
assert.ok(googleTransport.includes('translateWithGoogleFromBrowser') && googleTransport.includes("mode: 'cors'") && googleTransport.includes("credentials: 'omit'") && googleTransport.includes('translate.googleapis.com'), 'browser transport calls Google GTX directly without server egress or alternate providers');
assert.ok(googleTransport.includes('attempt < 4') && googleTransport.includes('Math.random()') && googleTransport.includes('retry-after'), 'browser translation retries transient Google throttling with exponential jitter');
assert.ok(!centralRoute.includes('env.AI') && !centralRoute.includes('translateWithCloudflareAI') && !centralRoute.includes('translateWithMyMemory'));
assert.ok(page.includes('const translateFieldsToPersianInBrowser') && page.includes('ZXQKEEPTERM'), 'automatic Persian translation protects names and numeric facts and runs through the authenticated browser transport');
const suggestionsView = page.slice(page.indexOf('function SuggestionsView'));
assert.ok(!suggestionsView.includes('submitToDeveloper') && !suggestionsView.includes('ارسال مستقیم به توسعه‌دهنده'), 'manager message inbox does not expose a separate developer-contact action');
assert.ok(page.includes('metadataTranslations') && page.includes('finalMetadataTranslations'), 'programme import translates metadata and late Wikipedia/Wikidata fallback descriptions before filling the form');
assert.ok(page.includes('browserTranslations') && page.includes('automaticTranslations'), 'manual and automatic decor research translate untranslated source excerpts in the browser');
assert.ok(!page.includes('decorOutputTranslations') && !page.includes('programmeOutputTranslations') && page.includes('Do not translate model output a second time') && page.includes('protected facts have already been checked by the server-side optimizer'), 'AI optimization output is not translated a second time, preserving exact names, dates, source citations and numeric facts');
const centralMetadata = readFileSync(new URL('../src/app/api/central/v1/fetch-show-info/route.ts', import.meta.url), 'utf8');
const legacyMetadata = readFileSync(new URL('../src/app/api/fetch-show-info/route.ts', import.meta.url), 'utf8');
for (const route of [centralMetadata, legacyMetadata]) {
  const start = route.indexOf('async function ensurePersianDescription');
  const end = route.indexOf('\n}\n', start);
  const translator = route.slice(start, end);
  assert.ok(translator.includes('translateWithGoogle'));
  assert.ok(!translator.includes('env.AI') && !translator.includes('ZAI.create()'));
}
console.log('PASS translation pipeline: Google Translate only; failures preserve source text without alternate-provider fallback.');
