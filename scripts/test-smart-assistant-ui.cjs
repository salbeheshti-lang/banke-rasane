/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'page.tsx'), 'utf8');
const fetchShowInfo = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'fetch-show-info', 'route.ts'), 'utf8');
const translationFallback = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'translation-fallback.ts'), 'utf8');

assert.ok(!/smartAssistant|handleSmartAssistant|دستیار پژوهشی و پیشنهاد اصلاح|\/api\/central\/v1\/smart-assistant/.test(page),
  'the unused programme-wide research assistant remains removed');
assert.ok(!page.includes('handleProgramAnalysis') && page.includes('onClick={handleIndependentQwenDecorAnalysis}') && page.includes('✧ تحلیل مستقل Qwen') && page.includes('پیش‌نمایش تحلیل تخصصی دکور'),
  'the Qwen decor analysis action remains independent from web search providers');
assert.ok(page.includes('autoTranslateDecorField') && page.includes('optimizingDescription') && page.includes('handleDecorTextSearch'),
  'translation, description optimization, and decor text search remain available');
assert.ok(page.includes('sessionStorage') && page.includes('decorSuggestionStorageKey') && page.includes('پاک‌کردن پیشنهادها'),
  'decor text suggestions remain stored within the browser tab and can be cleared');
assert.ok(page.includes('decorSuggestionTarget') && page.includes('appendDecorSuggestionToField'),
  'source suggestions can still be routed into the selected decor field');

const textStart = fetchShowInfo.indexOf("if (mode === 'decorTextOnly')");
const textEnd = fetchShowInfo.indexOf("if (mode === 'decorOnly' || mode === 'decorResearch')", textStart);
const decorTextBlock = fetchShowInfo.slice(textStart, textEnd);
assert.ok(textStart >= 0 && textEnd > textStart, 'the text-only decor search remains independent from image discovery');
assert.ok(!decorTextBlock.includes('fetchDecorImage(') && !decorTextBlock.includes('searchDecorImagesWithTavily('),
  'text-only decor research never launches image discovery');
assert.ok(decorTextBlock.includes('const titleQuery = cleanQuery(decorTitle)') &&
  decorTextBlock.includes('const freeWebQueries = apiDecorQueries.slice(0, 2)') &&
  decorTextBlock.includes('freeWebQueries.map(query => searchFreeWebEngine(engine, query))') &&
  decorTextBlock.includes("requestedEngine === 'both'"),
  'free web text search uses multiple full-title design queries through Google, Bing, or both');
assert.ok(decorTextBlock.includes("requestedTextProvider") &&
  decorTextBlock.includes('searchDecorResearchSources(db, providerQueries, decorTextProvider)'),
  'Tavily, Serper and Firecrawl text search remain independently selectable with multiple query variants');
assert.ok(decorTextBlock.includes('translationSkipped') && decorTextBlock.includes('acceptedTextSources') &&
  decorTextBlock.includes('translationStatus: isPersian'),
  'publisher excerpts retain translation and source review behavior');

assert.ok(fetchShowInfo.includes("const redirect = parsed.searchParams.get('u')") && fetchShowInfo.includes('atob(encoded.replace'),
  'Bing click-tracking redirect URLs are decoded to the actual publisher URL');
assert.ok(fetchShowInfo.includes("format=rss&count=20") && fetchShowInfo.includes("search?gbv=1"),
  'Bing RSS and Google simplified-HTML fallbacks are available when the primary parser fails');
assert.ok(fetchShowInfo.includes('httpResponsesReceived') && fetchShowInfo.includes('engineRuns'),
  'free-web diagnostics distinguish sent requests, HTTP responses, parser status and result counts');
assert.ok(fetchShowInfo.includes('isProgrammeSpecificDecorSource') && fetchShowInfo.includes('rejectedIrrelevantCandidates'),
  'API search results must match both the exact programme identity and set/design evidence');
assert.ok(fetchShowInfo.includes('if (index >= 4) return;') && fetchShowInfo.includes('slice(0, 700)'),
  'automatic publisher translation is capped to four short excerpts per Worker invocation');
assert.ok(translationFallback.includes('response.status === 429 || response.status === 403') &&
  translationFallback.includes('/too many subrequests/i.test(message)'),
  'Google translation stops retrying on rate limits and Worker subrequest exhaustion');

assert.ok(page.includes("type DecorSearchProvider = 'web' | 'tavily' | 'serper' | 'firecrawl'") &&
  page.includes("type DecorImageProvider = 'web' | 'tavily' | 'serper' | 'firecrawl'"),
  'Google/Bing, Firecrawl, Tavily and Serper remain four independent search choices for text and images');
assert.ok(page.includes('Google / Bing · رایگان') && page.includes('Firecrawl · مستقل') &&
  page.includes('Tavily · API مستقل') && page.includes('Serper · API مستقل'),
  'the UI labels all four provider paths independently');
assert.ok(page.includes('sessionStorage') && page.includes('decorSuggestionStorageKey') &&
  page.includes('decorSuggestionTarget') && page.includes('appendDecorSuggestionToField'),
  'source suggestions remain persisted in the tab and can be routed into decor fields');

process.stdout.write('PASS: decor text search uses multiple full-title design queries with selectable Google/Bing, independent Firecrawl/Tavily/Serper paths, and translation/source review.\\n');
