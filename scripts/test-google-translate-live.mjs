import assert from 'node:assert/strict';
import { translateWithGoogle } from '../src/lib/translation-fallback.ts';

const sample = "A weekday gabfest offering a female perspective on the day's headlines.";
const translated = await translateWithGoogle(sample);
assert.ok(translated, 'Google Translate must return a translation for a known English sentence');
assert.match(translated, /[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/, 'Google Translate result must contain Persian text');
assert.notEqual(translated.trim(), sample, 'Google Translate must not echo the original English sentence');
console.log('PASS live Google Translate: ' + translated);
