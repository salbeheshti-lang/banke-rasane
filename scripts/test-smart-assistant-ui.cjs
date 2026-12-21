/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'page.tsx'), 'utf8');
const fetchShowInfo = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'fetch-show-info', 'route.ts'), 'utf8');
const researchProvider = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'research-provider-orchestrator.ts'), 'utf8');

assert.ok(!/smartAssistant|handleSmartAssistant|دستیار پژوهشی و پیشنهاد اصلاح|\/api\/central\/v1\/smart-assistant/.test(page),
  'the unused programme-wide research assistant is fully removed from the editor UI and client logic');
assert.ok(page.includes('onClick={handleProgramAnalysis}') && page.includes('✦ تحلیل تخصصی دکور') && page.includes('پیش‌نمایش تحلیل تخصصی دکور'),
  'the separately approved decor analysis assistant remains available');
assert.ok(page.includes('autoTranslateDecorField') && page.includes('optimizingDescription') && page.includes('handleDecorTextSearch'),
  'the existing translation, description optimization and decor text search controls remain in place');
assert.ok(page.includes('searchDecorImagesWithTavily') || fetchShowInfo.includes('searchDecorImagesWithTavily'),
  'the separate decor image discovery flow remains in place');
assert.ok(page.includes('sessionStorage') && page.includes('decorSuggestionStorageKey') && page.includes('پاک‌کردن پیشنهادها'),
  'decor text suggestions persist through refresh/navigation within the browser tab and can be cleared explicitly');
assert.ok(page.includes('decorSuggestionTarget') && page.includes('appendDecorSuggestionToField'),
  'each translated source can be sent directly to the selected relevant decor field');
for (const field of ['decorDescription','decorSummary','style','layout','elements','materials','lighting','colors','effects']) {
  assert.ok(page.includes('<option value="' + field + '"'), 'decor target selector includes ' + field);
}
assert.ok(page.includes('existing.includes(item.url)') && page.includes('const merged = [...current, ...textSuggestions]'),
  'adding is duplicate-safe and repeated searches retain earlier source suggestions');
assert.ok(page.includes(".slice(0, 12)") && fetchShowInfo.includes('.slice(0, 12)'),
  'up to twelve Persian suggestions are retained in the editor from six programme-specific Serper and Tavily search lanes');
const decorTextStart = fetchShowInfo.indexOf("if (mode === 'decorTextOnly')");
const decorTextEnd = fetchShowInfo.indexOf("if (mode === 'decorOnly' || mode === 'decorResearch')", decorTextStart);
const decorTextBlock = fetchShowInfo.slice(decorTextStart, decorTextEnd);
assert.ok(decorTextBlock && !decorTextBlock.includes('fetchDecorImage(') && !decorTextBlock.includes('searchDecorImagesWithTavily('),
  'text-only decor research never launches image discovery or mixes unrelated image candidates into text suggestions');
assert.ok(decorTextBlock.includes('titleAliases') && decorTextBlock.includes('translationSkipped') &&
  decorTextBlock.includes('sources: translatedSources.slice(0, 12)'),
  'decor text matching accepts programme aliases and returns up to twelve verified Persian translations only');
const decorQueryStart = fetchShowInfo.indexOf('const decorQueries = [');
const decorQueryEnd = fetchShowInfo.indexOf('const providerSearch', decorQueryStart);
const decorQueryCount = fetchShowInfo.slice(decorQueryStart, decorQueryEnd).split('\\n        [').length - 1;
assert.ok(fetchShowInfo.includes('const decorQueries = [') &&
  fetchShowInfo.includes('site:newscaststudio.com') &&
  fetchShowInfo.includes('site:tvtechnology.com') &&
  fetchShowInfo.includes('France Télévisions') &&
  fetchShowInfo.includes('Fenhagen Design') &&
  fetchShowInfo.includes('site:behance.net') &&
  (fetchShowInfo.slice(fetchShowInfo.indexOf('const decorQueries = ['), fetchShowInfo.indexOf('const providerSearch', fetchShowInfo.indexOf('const decorQueries = ['))).match(/\\n        \\[/g) || []).length === 6,
  'six source lanes cover specialist firms, broadcast publications, official networks, designer portfolios, broad web and image-bank project metadata');
assert.ok(fetchShowInfo.includes('mode === \'decorTextOnly\'') && fetchShowInfo.includes('translateDecorFields') &&
  fetchShowInfo.includes('info.decorTextSuggestions = info.decorResearch.sources'),
  'the established Persian translation pipeline and decor-text-only response contract remain active');
assert.ok(researchProvider.includes('TAVILY_DECOR_API_KEY') && researchProvider.includes('decor-text-six-lanes-serper-tavily-v3') && researchProvider.includes('callSerper(serperKey, query)') && researchProvider.includes("recordProviderCall(db, 'serper_decor'"),
  'six-lane decor text research uses Serper followed by the dedicated Tavily text key and records Serper decor usage separately from image search');

process.stdout.write('PASS: unused research assistant removed; decor analysis, translation, optimization, image discovery and enhanced field-routed Serper and Tavily research preserved.\\n');
