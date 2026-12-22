/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'page.tsx'), 'utf8');
const fetchShowInfo = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'fetch-show-info', 'route.ts'), 'utf8');
const researchProvider = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'research-provider-orchestrator.ts'), 'utf8');

assert.ok(!/smartAssistant|handleSmartAssistant|دستیار پژوهشی و پیشنهاد اصلاح|\/api\/central\/v1\/smart-assistant/.test(page),
  'the unused programme-wide research assistant is fully removed from the editor UI and client logic');
assert.ok(page.includes('onClick={() => handleProgramAnalysis()}') && page.includes('✦ تحلیل تخصصی دکور') && page.includes('پیش‌نمایش تحلیل تخصصی دکور'),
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
  'up to twelve Persian suggestions are retained in the editor from the selected exact-query text provider');
const decorTextStart = fetchShowInfo.indexOf("if (mode === 'decorTextOnly')");
const decorTextEnd = fetchShowInfo.indexOf("if (mode === 'decorOnly' || mode === 'decorResearch')", decorTextStart);
const decorTextBlock = fetchShowInfo.slice(decorTextStart, decorTextEnd);
assert.ok(decorTextBlock && !decorTextBlock.includes('fetchDecorImage(') && !decorTextBlock.includes('searchDecorImagesWithTavily('),
  'text-only decor research never launches image discovery or mixes unrelated image candidates into text suggestions');
assert.ok(decorTextBlock.includes('const freeWebQuery =') && decorTextBlock.includes('translationSkipped') &&
  decorTextBlock.includes('sources: translatedSources.slice(0, 12)'),
  'decor text search uses the exact combined programme phrase and returns up to twelve translated or original source excerpts');
assert.ok(fetchShowInfo.includes('const decorQueries = [freeWebQuery]') &&
  fetchShowInfo.includes('selectedTextKeywords') &&
  fetchShowInfo.includes('const baseDecorQuery = [quoteSearchPhrase(decorTitle)') &&
  fetchShowInfo.includes('const apiDecorQuery = [baseDecorQuery, ...programmeTypeTerms]') &&
  fetchShowInfo.includes("decorTextProvider === 'web'") &&
  fetchShowInfo.includes('freeWebQuery = decorTextProvider') &&
  fetchShowInfo.includes('decorSearchContext.genres') &&
  fetchShowInfo.includes('manualTextQuery') &&
  !fetchShowInfo.includes('paidDecorQueries'),
  'free web keeps the exact full-title + TV show + decor phrase while the independent API lane retains selected filters');
assert.ok(fetchShowInfo.includes('mode === \'decorTextOnly\'') && fetchShowInfo.includes('translateDecorFields') &&
  fetchShowInfo.includes('info.decorTextSuggestions = info.decorResearch.sources'),
  'the established Persian translation pipeline and decor-text-only response contract remain active');
assert.ok(researchProvider.includes('TAVILY_DECOR_API_KEY') && researchProvider.includes("selectedProvider: 'web' | 'serper' | 'tavily' = 'web'") && researchProvider.includes("if (selectedProvider === 'web')") && researchProvider.includes('decor-text-exact-two-pages-v8-') && researchProvider.includes('callSerper(serperKey, query, page)') && researchProvider.includes('maxResults: 20') && researchProvider.includes("recordProviderCall(db, 'serper_decor'"),
  'exact-query decor text research defaults to free web, calls only the selected provider and meters Serper separately');

assert.ok(page.includes('decorTextProvider: decorTextActiveProvider') &&
  page.includes('await handleProgramAnalysis(true, updated)') &&
  page.includes('if (canReviewDecorSources && canAnalyzeDecor(updated)') &&
  page.includes('const reliableProposals') && page.includes('next.decorSources'),
  'authorized metadata import uses the selected independent provider and automatically fills only blank decor fields with source provenance');
process.stdout.write('PASS: decor analysis, auto-fill, translation, optimization, image discovery and independent Serper/Tavily research preserved.\\n');
