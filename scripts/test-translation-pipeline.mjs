import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { translateFieldsWithFallback } from '../src/lib/translation-pipeline.ts';

const fields = {
  summary: 'A new way of living',
  category: 'A talk show',
  style: 'already translated',
};

let googleCalls = 0;
let myMemoryCalls = 0;
const result = await translateFieldsWithFallback(
  fields,
  async () => ({
    // Simulate a model returning partial JSON and echoing one English value.
    summary: 'A new way of living',
    style: 'سبک زندگی',
  }),
  async (key) => {
    myMemoryCalls += 1;
    return key === 'category' ? 'برنامه گفت‌وگومحور' : null;
  },
  async (value) => {
    googleCalls += 1;
    return value === 'A new way of living' ? 'شیوه‌ای نو برای زندگی' : null;
  },
);

assert.equal(result.translations.summary, 'شیوه‌ای نو برای زندگی',
  'Non-Persian primary output must fall back to Google GTX');
assert.equal(result.translations.category, 'برنامه گفت‌وگو‌محور',
  'A missing primary field must fall back to MyMemory');
assert.equal(result.translations.style, 'سبک زندگی',
  'Valid Persian primary output must be retained');
assert.equal(result.serviceError, false);
assert.equal(result.translatedCount, 3);
assert.equal(result.engine, 'google-gtx');
assert.equal(myMemoryCalls, 2);
assert.equal(googleCalls, 1);

const failed = await translateFieldsWithFallback(
  { summary: 'No translation service available' },
  async () => null,
  async () => null,
  async () => null,
);
assert.equal(failed.translations.summary, 'No translation service available',
  'Failed providers must preserve the original text');
assert.equal(failed.serviceError, true);
assert.equal(failed.warnings.length, 1);

const centralRoute = readFileSync(new URL('../src/app/api/central/v1/translate/route.ts', import.meta.url), 'utf8');
assert.ok(centralRoute.includes('authenticateCentralRequest') && centralRoute.includes("hasCentralPermission(user, 'edit_shows')"),
  'central translation must authenticate and require edit permission');
assert.ok(centralRoute.includes('translation_rate_buckets') && centralRoute.includes('RETURNING count, reset_at'),
  'central translation must enforce an atomic per-user D1 quota');
assert.ok(centralRoute.includes('getCloudflareContext') && centralRoute.includes('env.AI'),
  'central translation must use the Cloudflare Workers AI binding');
assert.ok(!centralRoute.includes('getApiBaseForRequest') && !centralRoute.includes('/api/rate-limit/translate'),
  'central translation must not depend on a legacy remote API');

console.log('PASS translation pipeline: partial LLM, non-Persian output, per-field MyMemory/Google fallback, and safe preservation.');
