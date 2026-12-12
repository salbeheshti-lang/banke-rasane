import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { translateFieldsWithFallback } from '../src/lib/translation-pipeline.ts';

const fields = { summary: 'A new way of living', descriptionFa: 'Satirical newscaster Stephen Colbert', category: 'A talk show' };
let modelCalls = 0;
let myMemoryCalls = 0;
let googleCalls = 0;
const result = await translateFieldsWithFallback(
  fields,
  async (pending) => {
    modelCalls += 1;
    return { summary: 'شیوه‌ای نو برای زندگی', descriptionFa: 'ترجمهٔ مدل که باید کنار گذاشته شود', category: 'برنامه گفت‌وگومحور' };
  },
  async () => { myMemoryCalls += 1; return 'حافظه من'; },
  async (value) => {
    googleCalls += 1;
    if (value === 'A new way of living') return 'شیوه‌ای نو برای زندگی';
    if (value === 'Satirical newscaster Stephen Colbert') return 'استیون کولبر، مجری خبر طنزپرداز';
    if (value === 'A talk show') return 'تاک‌شو';
    return null;
  },
);
assert.equal(result.translations.summary, 'شیوه‌ای نو برای زندگی');
assert.equal(result.translations.descriptionFa, 'استیون کولبر، مجری خبر طنزپرداز',
  'Google translation should be preferred over a Persian-script but inaccurate model response');
assert.equal(result.translations.category, 'تاک‌شو');
assert.equal(result.engine, 'google-gtx');
assert.equal(result.serviceError, false);
assert.equal(result.translatedCount, 3);
assert.equal(modelCalls, 0, 'model must not be called when Google translated every field');
assert.equal(myMemoryCalls, 0);
assert.equal(googleCalls, 3);

const recovered = await translateFieldsWithFallback(
  { summary: 'A documentary series' },
  async () => { modelCalls += 1; return { summary: 'مستند سریالی' }; },
  async () => { myMemoryCalls += 1; return null; },
  async () => null,
);
assert.equal(recovered.translations.summary, 'مستند سریالی');
assert.equal(recovered.engine, 'llm');
assert.equal(modelCalls, 1);

const failed = await translateFieldsWithFallback(
  { summary: 'No translation service available' },
  async () => null,
  async () => null,
  async () => null,
);
assert.equal(failed.translations.summary, 'No translation service available');
assert.equal(failed.serviceError, true);
assert.equal(failed.warnings.length, 1);

const centralRoute = readFileSync(new URL('../src/app/api/central/v1/translate/route.ts', import.meta.url), 'utf8');
assert.ok(centralRoute.includes('authenticateCentralRequest') && centralRoute.includes("hasCentralPermission(user, 'edit_shows')"));
assert.ok(centralRoute.includes('translation_rate_buckets') && centralRoute.includes('RETURNING count, reset_at'));
assert.ok(centralRoute.includes('getCloudflareContext') && centralRoute.includes('env.AI'));
assert.ok(!centralRoute.includes('getApiBaseForRequest') && !centralRoute.includes('/api/rate-limit/translate'));
console.log('PASS translation pipeline: Google-first fidelity, model recovery, MyMemory last resort and source preservation.');
