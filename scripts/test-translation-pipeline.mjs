import assert from 'node:assert/strict';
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

console.log('PASS translation pipeline: partial LLM, non-Persian output, per-field MyMemory/Google fallback, and safe preservation.');
