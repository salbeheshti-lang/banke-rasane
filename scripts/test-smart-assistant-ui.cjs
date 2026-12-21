/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'page.tsx'), 'utf8');
const fetchShowInfo = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'fetch-show-info', 'route.ts'), 'utf8');

assert.ok(!/smartAssistant|handleSmartAssistant|دستیار پژوهشی و پیشنهاد اصلاح|\/api\/central\/v1\/smart-assistant/.test(page),
  'the unused programme-wide research assistant remains removed');
assert.ok(page.includes('onClick={handleProgramAnalysis}') && page.includes('✦ تحلیل تخصصی دکور') && page.includes('پیش‌نمایش تحلیل تخصصی دکور'),
  'the dedicated decor analysis assistant remains available');
assert.ok(page.includes('autoTranslateDecorField') && page.includes('optimizingDescription') && page.includes('handleDecorTextSearch'),
  'translation, description optimization, and decor text search remain available');
assert.ok(page.includes('sessionStorage') && page.includes('decorSuggestionStorageKey') && page.includes('پاک‌کردن پیشنهادها'),
  'decor text suggestions remain stored within the browser tab and can be cleared');
assert.ok(page.includes('decorSuggestionTarget') && page.includes('appendDecorSuggestionToField'),
  'source suggestions can still be routed into the selected decor field');

const textStart = fetchShowInfo.indexOf("if (mode === 'decorTextOnly')");
const textEnd = fetchShowInfo.indexOf("const decorQueries = [freeWebQuery]", textStart);
const decorTextBlock = fetchShowInfo.slice(textStart, textEnd);
assert.ok(textStart >= 0 && textEnd > textStart, 'the text-only decor search remains independent from image discovery');
assert.ok(!decorTextBlock.includes('fetchDecorImage(') && !decorTextBlock.includes('searchDecorImagesWithTavily('),
  'text-only decor research never launches image discovery');
assert.ok(decorTextBlock.includes('const baseDecorQuery = [quoteSearchPhrase(decorTitle)') &&
  decorTextBlock.includes('const freeWebQuery = baseDecorQuery') &&
  decorTextBlock.includes('const freeWebQueries = [baseDecorQuery]'),
  'the text query is exactly full programme title + TV show + decor');
assert.ok(decorTextBlock.includes("const decorTextProvider: 'web' | 'serper' | 'tavily' = 'web'") &&
  decorTextBlock.includes("provider: 'google-all-free'") &&
  decorTextBlock.includes('encodeURIComponent(baseDecorQuery)'),
  'text research uses Google All only');
assert.ok(!decorTextBlock.includes('decorSearchContext.genres') &&
  !decorTextBlock.includes('manualTextQuery') &&
  !decorTextBlock.includes('isProgrammeSpecificDecorSource') &&
  !decorTextBlock.includes('hasExactProgrammeTitle'),
  'no category, genre, manual filter, or programme-name content filter changes or rejects Google results');
assert.ok(decorTextBlock.includes('translationSkipped') && decorTextBlock.includes('acceptedTextSources'),
  'Google publisher excerpts still pass through the existing Persian translation and source-review pipeline');

assert.ok(page.includes('جست‌وجو در Google All') && page.includes('جست‌وجو در Google Images') &&
  page.includes('عبارت جست‌وجو ثابت است'),
  'the UI exposes the exact Google-only text and image search modes');
assert.ok(page.includes(`return name ? '"' + name.replace`) &&
  page.includes(`return title ? '"' + title.replace`),
  'text and image previews show the same short query');
assert.ok(!page.includes('Bing Images · دو صفحه اول') && !page.includes('پایپ‌لاین API · Tavily سپس Serper'),
  'the decor UI no longer exposes other search engines');

process.stdout.write('PASS: decor text search remains text-only, uses the exact Google All query, and keeps translation/source review.\\n');
