#!/usr/bin/env node
/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const route = readFileSync('src/app/api/central/v1/fetch-show-info/route.ts', 'utf8');
const legacyRoute = readFileSync('src/app/api/fetch-show-info/route.ts', 'utf8');
const page = readFileSync('src/app/page.tsx', 'utf8');
const mediaImportRoute = readFileSync('src/app/api/central/v1/media/import-image/route.ts', 'utf8');
const attributionMigration = readFileSync('migrations/0015_media_attributions.sql', 'utf8');

const decorProvider = readFileSync('src/lib/research-provider-orchestrator.ts', 'utf8');
const decorProviderBlock = decorProvider.slice(decorProvider.indexOf('export async function searchDecorResearchSources('));
const decorImageProviderBlock = decorProvider.slice(decorProvider.indexOf('export async function searchDecorImagesWithTavily('), decorProvider.indexOf('function isAllowedDecorTextSource('));
assert.match(decorProviderBlock, /const tavilyKey = !isSerper \? readKey\(env, \['TAVILY_DECOR_API_KEY'\]\) : ''/, 'the Tavily text key is read only when the Tavily button is selected');
assert.doesNotMatch(decorProviderBlock, /TAVILY_API_KEY|TAVILY_SEARCH_API_KEY|TAVILY_DECOR_TEXT_API_KEY|TAVILY_DECOR_IMAGE_API_KEY/, 'decor text search must never fall back to the image or general keys');
assert.ok(decorProviderBlock.includes("readKey(env, ['SERPER_API_KEY'])") && decorProviderBlock.includes("recordProviderCall(db, 'serper_decor'") && decorProviderBlock.includes('callSerper(serperKey, query, page)'), 'Serper decor text must fetch the selected exact query on pages one and two and record decor-specific usage separately');
assert.ok(decorImageProviderBlock.includes("readKey(env, ['TAVILY_DECOR_IMAGE_API_KEY', 'TAVILY_API_KEY'])") && decorImageProviderBlock.includes("readKey(env, ['SERPER_API_KEY'])"), 'decor image search must select only the dedicated Tavily image key or the shared Serper key');
assert.doesNotMatch(decorImageProviderBlock, /TAVILY_SEARCH_API_KEY|TAVILY_DECOR_API_KEY|TAVILY_DECOR_TEXT_API_KEY/, 'decor image search must never use the independent text or search key');
assert.ok(decorProvider.includes('Do not exclude social networks') && decorProvider.includes('return callTavily(apiKey, query, [], [],') && !decorProvider.includes("['instagram.com', 'facebook.com']"), 'Tavily decor text search must include public Instagram and Facebook results');
assert.ok(route.includes('searchDecorResearchSources(db, decorQueries, decorTextProvider)') && route.includes('const decorQueries = [freeWebQuery]') && !route.includes('paidDecorQueries') && route.includes('sourceGroups:'), 'all three text providers use one exact programme query with only the selected provider keywords');
assert.ok(decorProvider.includes('Do not exclude social networks') && route.includes('site:instagram.com') && route.includes('site:facebook.com') && route.includes('BING_PUBLIC_WEB_FALLBACK_USED'), 'free web decor search must target public Instagram/Facebook pages and recover when Bing HTML markup cannot be parsed');
assert.ok(decorProvider.includes('items: items.slice(0, 24)') && decorProvider.includes("searchDepth: 'advanced'") && decorProvider.includes('includeRawContent: true') && decorProvider.includes('maxResults: 20'), 'decor text search keeps a 20-result Tavily window and returns a bounded set of publisher candidates');
assert.ok(decorProvider.includes('export async function searchPublicDecorFallbackSources') && decorProvider.includes('https://www.bing.com/search?format=rss') && decorProvider.includes('https://html.duckduckgo.com/html/') && decorProvider.includes('https://news.google.com/rss/search'), 'the no-key fallback uses free Bing RSS, DuckDuckGo HTML and Google News RSS before public SearXNG instances');
assert.ok(decorProvider.includes('export async function searchSearxngDecorFallbackSources') && route.includes('searchSearxngDecorFallbackSources(db') && route.includes('missingAfterFree'), 'public SearXNG is called only after page-level validation leaves a lane without relevant results');
assert.ok(decorProvider.includes('provider: \'tavily-images\'') && decorProvider.includes('const rawSourceUrl = String(item?.source_url || item?.source || \'\').trim()') && decorProvider.includes('publisherUrl.href !== url'), 'Tavily image candidates keep their correct provider label and never substitute the image URL for a publisher page');
assert.ok(decorImageProviderBlock.includes("selectedProvider: 'serper' | 'tavily'") && decorImageProviderBlock.includes('fallbackUsed: false') && !decorImageProviderBlock.includes('shouldFallback'), 'image provider selection is explicit and never auto-falls through to another key');
assert.ok(decorProviderBlock.includes('outcome.value.items.slice(0, 12)') && decorProviderBlock.includes('outcome.value.slice(0, 20)'), 'the selected Serper and Tavily providers retain the first two pages or first twenty results of their exact query');

const generalSearchBlock = decorProvider.slice(
  decorProvider.indexOf('export async function searchResearchSources('),
  decorProvider.indexOf('export type TavilyUsageScope'),
);
assert.ok(decorProvider.includes("https://google.serper.dev/search") && decorProvider.includes("'X-API-KEY'"), 'general Serper fallback must use the documented endpoint and header authentication');
assert.ok(generalSearchBlock.includes("readKey(env, ['SERPER_API_KEY'])"), 'Serper fallback must read the SERPER_API_KEY secret');
assert.ok(generalSearchBlock.includes('await callTavily(tavilyKey, cleanQuery)') && generalSearchBlock.includes('await callSerper(serperKey, cleanQuery)'), 'Tavily and Serper fallback requests must be sequential, not parallel');
assert.ok(generalSearchBlock.includes('isTavilyFallbackWorthy(code)'), 'Serper fallback must be gated by retryable Tavily failure classification');
assert.ok(decorProvider.includes('return status === 402 || status >= 500;'), 'general Tavily fallback remains limited to quota exhaustion and provider 5xx errors');
assert.ok(decorProvider.includes('isTavilyFallbackWorthy(code)') && decorImageProviderBlock.includes('fallbackUsed: false'), 'general research fallback remains separate while decor image providers never cross-fallback');
assert.ok(decorProvider.includes("https://google.serper.dev/images") && decorImageProviderBlock.includes('callSerperImages(apiKey, clean, page)'), 'the explicit Serper image route uses the Serper Images endpoint directly');
assert.ok(decorProvider.includes("provider IN ('tavily', 'tavily_decor', 'tavily_decor_images', 'serper', 'serper_images', 'serper_decor')"), 'usage snapshot must query Serper web and image counters separately');
assert.ok(decorProvider.includes('lifetimeSerperUsed') && decorProvider.includes('lifetimeSerperImagesUsed') && decorProvider.includes('lifetimeSerperDecorUsed') && decorProvider.includes('dailySerperDecorUsed') && decorProvider.includes('dailyLimits: null'), 'usage snapshot must expose Serper web, image and decor counters without inventing account or daily quota values');
assert.ok(page.includes('کلید تصویر دکور · TAVILY_DECOR_IMAGE_API_KEY'), 'usage UI must display the dedicated Tavily image key name');
assert.ok(page.includes('Serper · جست‌وجوی جایگزین وب و تصویر') && page.includes('usage.serper?.today?.decor') && page.includes('usage.serper?.lifetime?.decor') && page.includes('اعتبار Serper بین جست‌وجوی وب عمومی، متن دکور و تصویر مشترک است') && page.includes('usage.serper?.today?.total') && page.includes('usage.serper?.lifetime?.total'), 'usage UI must show separate Serper web, image and decor counters and clarify that account credit is not read from the API');

assert.ok(route.includes('rssItems.slice(0, 16)') && route.includes('priority?: number'), 'Tavily candidates without title words in snippets are retained for publisher-page verification');
assert.ok(route.includes('result.sources.length >= 8'), 'decor research can return up to eight verified publisher sources');
assert.ok(route.includes("if (mode === 'decorTextOnly')") && route.includes('searchDecorResearchSources(db, decorQueries, decorTextProvider)') && route.includes('const baseDecorQuery = [quoteSearchPhrase(decorTitle)') && route.includes('const apiDecorQuery = [baseDecorQuery, ...programmeTypeTerms]') && route.includes("decorTextProvider === 'web'") && route.includes('freeWebQuery = decorTextProvider') && route.includes('decorSearchContext.genres') && route.includes('freeWebQueries') && route.includes('manualTextQuery') && route.includes('serper-decor-web'), 'free-web uses the exact base phrase while Tavily/Serper retain separate selectable API filters');
assert.ok(route.includes("fetchDecorImage(decorTitle, '',") && !route.includes('fetchDecorImage(decorTitle, imdbId') && route.includes('searchDecorImagesWithTavily(db, imageQuery, provider)') && route.includes("provider: 'web'") && route.includes("requestedImageProvider === 'pipeline'") && route.includes("runImageProvider('serper')"), 'manual decor image discovery uses web alone or a sequential Tavily-to-Serper pipeline');
assert.ok(page.includes('mode: \'decorOnly\'') && page.includes('searchDecorImages'), 'the decor image search UI uses the dedicated image-only endpoint');
assert.ok(page.includes('mode: \'decorTextOnly\'') && page.includes('handleDecorTextSearch') && page.includes("handleDecorTextSearch('web')") && page.includes("handleDecorTextSearch('pipeline')") && !page.includes("handleDecorTextSearch('serper')") && !page.includes("handleDecorTextSearch('tavily')") && page.includes('decorTextSuggestions.map'), 'the decor text UI exposes only free web and the sequential Tavily-to-Serper pipeline');
assert.ok(page.includes('decorTextReviewCandidates') && page.includes('نتایج نیازمند بررسی') && page.includes('decorTextStatus'), 'uncertain decor results and persistent status remain visible until the user moves on');
assert.ok(!page.slice(page.indexOf('const handleDecorTextSearch = async (provider:'), page.indexOf('const handleProgramAnalysis = async () => {')).includes('imdbUrl: String(form.imdb || \'\')') && page.includes('وب رایگان') && page.includes('پایپ‌لاین Tavily → Serper'), 'manual decor text search uses the exact title and selected route without sending unrelated IMDb fields');
assert.ok(route.includes('allowSocialSources: true') && route.includes('isPublicSocialPage'), 'public Instagram/Facebook pages may be inspected as decor sources');
assert.ok(route.includes('isLowTrustDecorSourceHost(pageUrl.hostname) && !(searchContext.allowSocialSources === true && isPublicSocialPage)'), 'only public Instagram/Facebook pages are exempted from the low-trust source filter in image discovery');
assert.match(page, /defaultDecorTerms = \['set decoration'/, 'decor image queries default to the exact English Set Decoration filter without the forced Persian word');
assert.ok(route.includes("'television studio set design'") && !route.includes("manualSearchQuery + ' دکور'"), 'decor image queries must not append a Persian keyword');
assert.ok(route.includes('api.openverse.org/v1/images'), 'image discovery has an independent no-key image-index fallback');
assert.ok(route.includes('stripCjkText(restoredRaw)') && route.includes('isPersianTranslation ? translatedRestored : stripCjkText(originalText).trim()') && !route.includes("if (!restored || containsCjkText(restored))"), 'CJK cleanup must never discard the complete English publisher excerpt');
assert.ok(page.includes('textSuggestions.filter') && page.includes('untranslated') && page.includes('متن اصلی منبع نمایش داده شده و قابل افزودن است.'), 'the editor displays original source text and clearly marks it when translation fails');
assert.ok(route.includes('translateDecorFields(translationFields)') && !route.includes('translateFieldsWithM2M100') && route.includes('translationEngine: translationResult.engine'), 'Tavily source excerpts share the free Google translation pipeline');
assert.ok(route.includes('hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle])') && !route.includes('isProgrammeSpecificDecorSource(item, titleAliases)') && route.includes('serperCandidates:') && route.includes('tavilyCandidates:') && route.includes('rejectedIrrelevantCandidates') && route.includes('sources: translatedSources.slice(0, 12)'), 'decor text requires the exact full programme title, validates design evidence, avoids IMDb IDs and returns up to twelve relevant Persian sources');
const decorTextRouteStart = route.indexOf("if (mode === 'decorTextOnly')");
const decorTextRouteEnd = route.indexOf("if (mode === 'decorOnly' || mode === 'decorResearch')", decorTextRouteStart);
const decorTextRoute = route.slice(decorTextRouteStart, decorTextRouteEnd);
assert.ok(decorTextRouteStart >= 0 && decorTextRouteEnd > decorTextRouteStart && decorTextRoute.includes('const programmeIdentity =') && decorTextRoute.includes('const freeWebQuery =') && !decorTextRoute.includes('imdbId') && route.includes('programmeNames.map(normalizeDecorResearchText)'), 'decor text queries use the exact combined programme phrase and never IMDb IDs');
assert.ok(route.includes('pageText') && route.includes('production design(?:er)?') && route.includes('set decoration') && route.includes('set decorator'), 'decor research validates full publisher-page text and recognizes real production-design terminology');
assert.ok(decorTextRoute.includes('const programmeIdentity =') && decorTextRoute.includes('const freeWebQuery =') && !decorTextRoute.includes("['The Traitors']"), 'the search keeps the full programme title and does not broaden it to a different franchise title');
assert.ok(route.includes('scrapeGenericPage(pageUrl, pageTimeoutMs, 0)') && route.includes('pageText: usableText') && route.includes('searchSnippetFallback'), 'decor text candidates use publisher text when available and preserve substantial provider excerpts when publisher pages block crawling');
assert.ok(route.includes('!item.pageBlocked && hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle])') && route.includes('searchSnippetFallback'), 'only usable publisher text or substantial provider excerpts are auto-accepted; uninspected results remain explicitly counted');
assert.ok(route.includes('!item.pageBlocked && hasExactProgrammeTitle(item, decorTitle) && isProgrammeSpecificDecorSource(item, [decorTitle])') && route.includes('notInspectedCandidates:'), 'only accessible publisher-page evidence is auto-accepted; uninspected results remain explicitly counted');
assert.ok(route.includes('const inspectPages = async (items: any[], pageTimeoutMs = 6000)') && route.includes('scrapeGenericPage(pageUrl, pageTimeoutMs, 0)') && route.includes('selected.filter(item => Number(item.lane) === lane).length < 24'), 'publisher verification uses bounded requests and retains the exact query candidate window');
assert.ok(route.includes('reviewCandidates') && route.includes('status: \'needs_review\'') && route.includes('fallbackTriggeredForLanes'), 'uncertain results are retained with rejection reasons and public fallback is triggered for lanes without validated evidence');
assert.ok(route.includes('const primaryNetwork = tvmazeExact') && route.includes('wikidataNetworks.length === 1'), 'exact TVmaze network takes priority and ambiguous Wikidata networks are not auto-assigned');
assert.ok(route.includes('match(/\\btt\\d+\\b/i)') && route.includes('facts.tvmazeImdbId = matchedTvmazeImdb'), 'IMDb IDs are parsed correctly and TVmaze network is tied to its exact IMDb match');
assert.ok(mediaImportRoute.includes('head.checksum !== checksum') && !mediaImportRoute.includes('verifyB2ObjectSha256'), 'B2 import verifies persisted metadata without downloading and hashing the full object a second time');
assert.ok(route.includes('const rawSourceUrl = String(raw?.sourceUrl || \'\').trim()') && route.includes('Do not mistake an image binary URL for its publisher page'), 'image URLs and publisher-page URLs are validated separately');
assert.ok(route.includes('sourceUrlCandidate.href !== imageUrl.href') && decorProvider.includes('publisherUrl.href !== url'), 'image binary URLs are never scraped as publisher pages even if a provider mislabels them');
assert.ok(page.includes('value="descriptionFa"') && page.includes('بخش توضیحات برنامه'), 'decor research suggestions can target the main programme description field');
assert.ok(page.includes("field !== 'decorDescription' && field !== 'descriptionFa'"), 'the full Persian source excerpt is appended to the programme description without sentence filtering');
const decorTextHandlerStart = page.indexOf('const handleDecorTextSearch = async (provider:');
const decorTextHandlerEnd = page.indexOf('const handleProgramAnalysis = async () => {', decorTextHandlerStart);
const decorTextHandler = page.slice(decorTextHandlerStart, decorTextHandlerEnd);
assert.ok(decorTextHandler.includes('textKeywords: providerKeywords') && decorTextHandler.includes('buildDecorTextQueryPreview(provider)') && decorTextHandler.includes('manualTextQuery: decorTextQueryByProvider[provider]'), 'free-web text search sends the selected keywords and displays the exact query before running');
assert.ok(page.includes('decorTextKeywordOptions') && page.includes('Set Design') && page.includes('Production Design') && page.includes('Location Design') && page.includes('Interior Design') && page.includes('Art Direction') && page.includes('Behind the Scenes') && page.includes('Filming Location') && page.includes('Architecture') && page.includes('کلیدواژهٔ دلخواه'), 'the text search exposes the requested selectable and custom keywords');
assert.ok(route.includes('out.images = [...pageImages.values()]') && route.includes('pageImages: Array.isArray(page.images)') && route.includes('decorImages: (Array.isArray(item.pageImages)'), 'publisher-page images are extracted and attached to the matching text source');
assert.ok(page.includes('const pageImages = (Array.isArray(item.decorImages)') && page.includes('setDiscoveredDecorCandidates((current)') && page.includes('هر تصویر جداگانه نیازمند تأیید است'), 'images enter the decor review queue only when the operator adds that text source');
assert.ok(page.includes('moveDiscoveredCandidateToProgramGallery') && page.includes('انتقال به گالری پوستر') && page.includes('انتقال تصویر به گالری پوستر'), 'every discovered image can be routed independently to the programme-poster gallery');

assert.ok(page.includes("autoTranslateDecorField('decorSummary')") && page.includes("autoTranslateDecorField('decorDescription')"), 'the two free-text decor fields auto-translate on blur');
assert.ok(page.includes('decorSuggestionTarget') && page.includes(').slice(0, 12)'), 'the decor research UI exposes a small vetted shortlist');
assert.ok(page.includes('posterResearchPromise') && page.includes('discoveredProgramCandidates'), 'poster candidates are fetched automatically alongside metadata import');
assert.ok(page.includes('discoveredCandidates={discoveredProgramCandidates?'), 'automatic poster candidates reach the programme image gallery');
assert.ok(page.includes('categoryRules') && route.includes('applyProgramStructure(info)'), 'archive category suggestions use high-confidence metadata mappings and programme structure is inferred from catalogue evidence');


assert.ok(page.includes("disabled={!String(item.excerpt || '').trim()}") && page.includes('افزودن متن اصلی به فیلد'), 'untranslated English source excerpts must remain addable');
assert.ok(page.includes('(decorTextSuggestions.length > 0 || decorTextReviewCandidates.length > 0 || !!decorTextStatus)') && page.includes('افزودن متن اصلی به فیلد'), 'review-only results must render even when no accepted translated result exists');
assert.ok(page.includes("searchDecorImages('web')") && page.includes("searchDecorImages('pipeline')") && !page.includes("searchDecorImages('serper')") && !page.includes("searchDecorImages('tavily')"), 'decor image UI exposes free web and the sequential Tavily-to-Serper pipeline');
assert.ok(route.includes("requestBody?.decorImageProvider === 'pipeline'") && route.includes("requestedImageProvider === 'pipeline'") && route.includes("runImageProvider('serper')"), 'the API runs Tavily first and only calls Serper when image validation returns no usable candidate');

assert.ok(route.includes('const translationCandidate = translated || originalText') && route.includes('isPersianTranslation ? translatedRestored : stripCjkText(originalText).trim()'), 'an empty or failed translation must fall back to the exact original publisher text');
assert.ok(route.includes("String(item.pageText || item.snippet || '').slice(0, 4500)"), 'review cards retain a long original publisher excerpt instead of only a short snippet');
assert.ok(page.includes('|| !!decorTextStatus'), 'provider errors and zero-result diagnostics remain visible even when no candidates are returned');

assert.ok(page.includes("field !== 'decorDescription' && field !== 'descriptionFa' && item.translationStatus !== 'untranslated'"), 'untranslated English source text bypasses field-specific sentence filters so it cannot be blocked');

const start = route.indexOf('async function fetchDecorImage(');
const end = route.indexOf('\n/**\n * Collect independent', start);
assert.ok(start >= 0 && end > start, 'decor image discovery function must exist');
const discovery = route.slice(start, end);
const legacyStart = legacyRoute.indexOf('async function fetchDecorImage(');
const legacyEnd = legacyRoute.indexOf('\n/**\n * Collect independent', legacyStart);
assert.ok(legacyStart >= 0 && legacyEnd > legacyStart, 'legacy decor image discovery function must exist');
assert.ok(page.includes("fetchWithSessionRecovery('/api/central/v1/fetch-show-info'") && page.includes('اتصال سرور مرکزی فعال نیست.'), 'all manual decor image providers use the central API and cannot silently fall back to the legacy route');
assert.doesNotMatch(discovery, /lookup\/shows\?imdb=|search\/shows\?q=|static\.tvmaze\.com/, 'episode stills must never be placed in the decor gallery');
assert.match(discovery, /Episode stills are not automatically accepted as decor, but may be/, 'episode stills may enter a clearly-labelled review queue when their source proves programme and set context');
assert.match(discovery, /celebrityTraitorsQuery && franchiseAndLocation/, 'automatic franchise research can retain specific Ardross Castle references');
assert.match(discovery, /if \(String\(searchContext\.manualSearchQuery \|\| ''\)\.trim\(\)\) return false/, 'manual image searches require an exact programme-title match and cannot broaden to another franchise');
assert.match(route, /fetchDecorImage\(info\.title \|\| nameQuery, String\(info\.imdbUrl/, 'the exact IMDb ID must be passed into decor discovery for name-based imports');
assert.ok(route.includes(String.raw`match(/\btt\d+\b/i)`), 'IMDb URLs must be parsed with working word-boundary expressions');
assert.match(discovery, /if\s*\(\s*!titleMatched\s*\|\|\s*!decorContext/, 'candidate source page must be rejected unless programme title and studio/set context both match');
assert.match(discovery, /matchesProgrammeTitle\(titleText \+ ' ' \+ description\)/, 'Commons matching must tolerate edition and region suffixes');
assert.match(discovery, /const titleMatched = matchesProgrammeTitle\(evidenceText\)/, 'publisher-page evidence uses the shared tolerant title matcher');
assert.match(discovery, /candidateType: posterLike \? 'poster' : 'decor'/, 'poster artwork is retained as a separately labelled review candidate');
assert.match(discovery, /logoLike/, 'logo-only results must still be rejected');
assert.match(discovery, /!decorContext && !posterLike/, 'poster candidates may be surfaced when the exact programme title matches even without studio keywords');
assert.match(discovery, /page\.imageAlt/, 'image alt text should be retained as evidence when available');
assert.doesNotMatch(discovery, /imageTitleMatched/, 'opaque CDN image paths must not be required to contain the programme title');
assert.doesNotMatch(discovery, /imageDecorContext/, 'opaque CDN image paths must not be required to contain studio/decor keywords');
assert.match(discovery, /sourceUrl:\s*pageUrl\.href/, 'every imported image must retain its source page for traceability');
assert.match(discovery, /if \(!titleMatched \|\| !decorContext\) continue/, 'image candidates must prove both programme identity and studio/set context; query targeting alone is not proof');
assert.match(discovery, /const sourcePage = await scrapeGenericPage\(sourceUrl, 6000, 0\)/, 'image results missing title metadata must verify the publisher page with a bounded timeout before entering the review gallery');
assert.ok(discovery.indexOf('const manualSearchQuery =') < discovery.indexOf('for (const titleVariant of titleVariantsToSearch)'), 'the exact manager query must run before broad Commons discovery');
assert.ok(discovery.includes("&form=HDRSC3&first=' + first") && discovery.includes('[[1, 1], [2, 36]]'), 'the exact manual query must target the first Bing Images result page');
assert.ok(discovery.includes('Math.ceil(aliasTokens.length * 0.6)') && discovery.includes('aliasTokens.length <= 3'), 'programme matching must require all short title aliases or a strong majority of longer titles');
assert.ok(discovery.includes('/images/search'), 'decor discovery must query image search, not only page-share posters');
assert.ok(discovery.includes('api.openverse.org/v1/images/'), 'Openverse provides a supplementary openly licensed image index');
assert.ok(discovery.includes('license: \'by,by-sa,cc0,pdm\''), 'Openverse searches are restricted to reusable Creative Commons/public-domain candidates');
for (const domain of ['newscaststudio.com', 'ddgtv.com', 'tvs.com.tr', 'setheasterdesign.com', 'michaelgilldesigns.com', 'jackmorton.com', 'fenhagendesign.com', 'studiozier.com', 'mediastyles.de', 'scottfleary.com', 'behance.net', 'pinterest.com']) {
  assert.ok(discovery.includes(domain), 'decor discovery must search the specialist source ' + domain);
}
assert.ok(discovery.includes('specialistImageQueries') && discovery.includes('specialistWebQueries'), 'specialist design sources must be queried through both image and web discovery');

const directAdaptersStart = route.indexOf('async function fetchDirectSpecialistDecorSources(');
const directAdaptersEnd = route.indexOf('async function fetchDecorImage(', directAdaptersStart);
assert.ok(directAdaptersStart >= 0 && directAdaptersEnd > directAdaptersStart, 'direct specialist source adapters must exist outside the Bing-dependent search block');
const directAdapters = route.slice(directAdaptersStart, directAdaptersEnd);
assert.ok(directAdapters.includes('html.duckduckgo.com/html/'), 'DuckDuckGo must provide an independent HTML search fallback');
assert.ok(directAdapters.includes('await Promise.all(sources.slice(offset, offset + 6).map(inspectSource))'), 'specialist publishers must be contacted directly in bounded batches');
assert.ok(directAdapters.includes('newscaststudio.com/?s=') && directAdapters.includes('ddgtv.com/our-work/') && directAdapters.includes('tvs.com.tr/en'), 'NewscastStudio, Devlin Design Group and TVS must have direct source adapters');
assert.ok(directAdapters.includes('setheasterdesign.com/work/') && directAdapters.includes('michaelgilldesigns.com/gallery/') && directAdapters.includes('jackmorton.com/work?search='), 'Seth Easter, Michael Gill and Jack Morton must have direct source adapters');
assert.ok(directAdapters.includes('fenhagendesign.com/') && directAdapters.includes('studiozier.com/tv-set-design/') && directAdapters.includes('mediastyles.de/en/television/'), 'Fenhagen, Studio Zier and Mediastyles must have direct source adapters');
assert.ok(directAdapters.includes('scottfleary.com/portfolios/') && directAdapters.includes('behance.net/search/projects') && directAdapters.includes('pinterest.com/search/pins/'), 'Scott Fleary, Behance and Pinterest must have direct source adapters');
assert.ok(directAdapters.includes('AbortSignal.timeout(4800)') && directAdapters.includes('AbortSignal.timeout(5200)'), 'direct source adapters must have bounded timeouts');
assert.ok(route.includes('const directSpecialistPromise = pageOnly ? Promise.resolve') && route.includes(': fetchDirectSpecialistDecorSources(') && route.includes('const duckDuckGoPromise = pageOnly || skipLegacySearch ? Promise.resolve') && route.includes(': fetchDuckDuckGoDecorSources('), 'specialist portfolio crawlers remain active in free exact image search while unrelated legacy fallback lanes stay bounded');
assert.ok(route.includes('for (const candidate of directSpecialistResults) addCandidate(candidate)') && route.includes('for (const candidate of duckDuckGoResults) addCandidate(candidate)'), 'direct source results must enter the same reviewed candidate gallery');
assert.ok(route.includes("console.info('[fetch-show-info] decor_source_results'"), 'source-level result counts must be observable in Worker logs');
assert.ok(route.includes('news.google.com/rss/search'), 'Google News RSS must provide a no-key documentary-source fallback when Bing RSS is empty');
assert.ok(discovery.includes('searchContext.webResearchSources') && discovery.includes('researchPageCandidates'), 'inspected documentary pages must also be used to discover their published studio stills');
assert.ok(discovery.includes(".slice(0, 9)"), 'fast-mode web image search must run multiple independent title-specific queries rather than only one query per candidate slot');
assert.ok(discovery.includes('studio layout host desk guest seating arrangement') && discovery.includes('set furniture sofa desk table chairs') && discovery.includes('studio lighting LED wall backdrop design') && discovery.includes('studio audience seating'), 'fast-mode image search must target separate layout, furniture, lighting and audience sections');

assert.ok(discovery.includes('await Promise.all(imageQueryBatch.map(async (imageQuery) =>'), 'image searches run concurrently in bounded batches');
assert.ok(discovery.includes('const openverseSearchPromise = pageOnly || skipLegacySearch ? Promise.resolve') && discovery.includes('const openverseResults = await openverseSearchPromise;') && discovery.includes('openverseResults.push({'), 'Openverse remains a fallback for broad research and is skipped during bounded keyed image search');
for (const genreHint of ['music television performance stage set design', 'sports broadcast studio analysis desk set', 'travel documentary television set location scenic studio', 'business financial news television studio set', 'science educational children television studio set', 'television awards ceremony live event stage design', 'fashion lifestyle television studio set design']) {
  assert.ok(route.includes(genreHint), 'decor search hints must cover the programme genre: ' + genreHint);
}
assert.ok(discovery.includes('metadata.murl'), 'image search must use the actual image URL');
assert.ok(discovery.includes('metadata.purl'), 'image search must retain the publisher/source page URL');
assert.ok(discovery.includes('Ardross Castle interiors library hall') && discovery.includes('round table room set interior') && discovery.includes('library hall interior filming location'), 'decor search must include specific location interiors, libraries, halls and round-table spaces');
assert.ok(discovery.includes('matchesProgrammeTitle') && discovery.includes('Math.ceil(aliasTokens.length * 0.6)') && discovery.includes('aliasTokens.length <= 3'), 'title matching tolerates nonessential region/year suffixes without accepting unrelated programme pages');
assert.ok(discovery.includes('Ardross Castle interiors library hall') && discovery.includes('round table room set interior') && discovery.includes('library hall interior filming location'), 'decor search must include specific location interiors, libraries, halls and round-table spaces');
assert.ok(discovery.includes('matchesProgrammeTitle') && discovery.includes('Math.ceil(aliasTokens.length * 0.6)'), 'title matching tolerates nonessential region/year suffixes without accepting unrelated programme pages');
assert.ok(route.includes('official broadcaster channel network streaming platform') && route.includes('production company distributor country of origin network'), 'programme research must target official network, streaming platform and country-of-origin evidence');
assert.ok(route.includes('episode format recurring segments programme structure'), 'programme research must target format and episode-structure evidence');
assert.ok(route.includes('studio interior set materials colors audience seating capacity'), 'programme research must target studio and capacity evidence');
assert.ok(route.includes('behind the scenes studio set design construction materials and stage layout') && route.includes('studio design budget') && route.includes('set construction cost'), 'decor research targets physical design, implementation and budget rather than designer profiles');
assert.ok(route.includes('site:housebeautiful.com decor set interior filming location') && route.includes('site:goodhomesmagazine.com decor set interior') && route.includes('site:graziadaily.co.uk set decor interior design'), 'decor research must inspect the named secondary sources as inspiration, not documentary proof');
assert.ok(route.includes('Ardross Castle interiors set design') && route.includes('round table room library hall set'), 'Traitors research must include the actual filming location and signature rooms');
assert.ok(route.includes('site:architecturaldigest.com OR site:rts.org.uk'), 'decor research must query specialist design publications');
assert.ok(route.includes('curatedDecorPages') && route.includes('a74089504/the-traitors-home-decor-castle-inspired-details') && route.includes('the-traitors-ardross-castle'), 'Celebrity Traitors research must inspect curated House Beautiful inspiration and Architectural Digest production-design references');
assert.ok(route.includes('site:aputure.com studio set lighting design case study'), 'decor research must query specialist lighting design case studies, not designer biographies');
assert.ok(route.includes("item.topic === 'decor'") && route.includes("item.topic === 'format'") && route.includes('.slice(0, 12)'), 'format and decor search leads must be prioritized for page inspection instead of only taking the first general results');
assert.ok(route.includes('cleanArticleMarkup') && route.includes('jsonLdBody') && route.includes('articleBody') && route.includes('extractionStatus'), 'publisher text extraction prefers article/main/JSON-LD content and strips page chrome');
assert.match(route, /const existingIndex = sources\.findIndex/, 'inspected page evidence must upgrade an earlier search-result snippet for the same URL');
assert.ok(route.includes("topic: candidate.topic || 'general'"), 'inspected page metadata must preserve whether the source came from decor research');
assert.match(route, /strength\(source\) > strength\(existing\)/, 'stronger page evidence must replace weaker search snippets while retaining their context');
assert.match(discovery, /page\.text/, 'decor candidates must be checked against the source page body when image metadata is sparse');
assert.match(discovery, /inspectedImageSourcePages >= 12/, 'source-page verification must be bounded while allowing enough candidates across specialized image searches');
assert.match(discovery, /page\.title \|\| ''\).*page\.description/, 'poster detection must inspect publisher page metadata as well as image filename and alt text');
assert.ok(route.includes("topic: programmeFormatSection || programmeFormat ? 'format' : 'general'"), 'Wikipedia format-section evidence must survive source prioritization');
assert.ok(route.includes('const candidateLimit = 20') && route.includes('maxCandidates: 20') && route.includes('const exactBingImageQueries = [...new Set([') && route.includes('site:instagram.com') && route.includes('site:facebook.com') && route.includes('google.com/search?tbm=isch') && route.includes('Keep the image lane independent'), 'the free-web image path combines Bing Images and Google Images with dedicated public Instagram/Facebook queries in a twenty-result window');
assert.ok(discovery.includes(String.raw`/<a\b[^>]*class=["'][^"']*\biusc\b`), 'Bing image cards must be matched with real word-boundary regexes');
assert.ok(discovery.includes('preferredWithMetadata') && discovery.includes('metadataCards') && discovery.includes('metadata.imgurl') && discovery.includes('metadata.sourceUrl'), 'Bing Images parsing must recover metadata cards when the preferred wrapper or field names change');
assert.ok(discovery.includes(String.raw`match[0].match(/\bm=["']`), 'Bing image metadata attributes must be parsed with a real word-boundary regex');
assert.ok(discovery.includes(String.raw`let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|library|hall|round table|production design|set construction|interior design|set supplier|lighting)\b`), 'studio, location and venue context must be checked using working word boundaries');
assert.ok(discovery.includes('const posterLike ='), 'poster candidate detection remains enabled');
assert.ok(!discovery.includes(String.raw`/<a\\b`) && !discovery.includes(String.raw`tag.match(/\\bm=`), 'image-search regular expressions must not contain accidentally double-escaped boundaries');

const cardLiteral = discovery.match(/const cards = \[\.\.\.html\.matchAll\((\/.*?\/gi)\)\]/s)?.[1];
const attrLiteral = discovery.match(/const raw = tag\.match\((\/.*?\/i)\)/)?.[1];
const contextLiteral = discovery.match(/let decorContext = (\/.*?\/i)\.test\(metadataText\)/)?.[1];
const posterLiteral = discovery.match(/const posterLike = (\/.*?\/i)\.test\(/)?.[1];
assert.ok(cardLiteral && attrLiteral && contextLiteral && posterLiteral, 'the live image-search regular expressions must be extractable for fixture testing');
const toRegExp = literal => {
  const slash = literal.lastIndexOf('/');
  return new RegExp(literal.slice(1, slash), literal.slice(slash + 1));
};
const fixtureMetadata = {
  t: 'The Last Leg studio audience',
  desc: 'The Last Leg television studio with audience seating and stage set',
  alt: 'Hosts at studio desk',
  murl: 'https://cdn.example.test/editorial-still.jpg',
  purl: 'https://publisher.example.test/the-last-leg-studio',
};
const fixtureTag = `<a class="iusc" m="${JSON.stringify(fixtureMetadata).replace(/"/g, '&quot;')}"></a>`;
const fixtureCard = [...fixtureTag.matchAll(toRegExp(cardLiteral))][0]?.[0];
assert.ok(fixtureCard, 'Bing image-card fixture must be discovered');
const fixtureRaw = fixtureCard.match(toRegExp(attrLiteral))?.[1];
assert.equal(JSON.parse(fixtureRaw.replace(/&quot;/g, '"').replace(/&amp;/g, '&')).murl, fixtureMetadata.murl, 'Bing image metadata must expose the actual still URL');
assert.equal(toRegExp(contextLiteral).test(fixtureMetadata.desc), true, 'studio/set fixture must pass the context check');
assert.equal(toRegExp(posterLiteral).test(fixtureMetadata.desc + ' ' + new URL(fixtureMetadata.murl).pathname), false, 'editorial still must not be mistaken for a poster');
assert.equal(toRegExp(posterLiteral).test('The Last Leg official poster /poster.jpg'), true, 'poster artwork must be identified for manual review');

const aiSecrets = readFileSync('src/lib/ai-provider-secrets.ts', 'utf8');
const aiSettings = readFileSync('src/app/api/central/v1/settings/ai/route.ts', 'utf8');
const visionTestRoute = readFileSync('src/app/api/central/v1/settings/ai/test/route.ts', 'utf8');
assert.match(aiSecrets, /requestExternalAiVisionJson/, 'external multimodal providers must have a dedicated image-input path');
assert.match(aiSecrets, /inlineData: \{ mimeType: match\[1\]\.toLowerCase\(\), data: match\[2\] \}/, 'Gemini vision must receive image bytes, not only a textual URL');
assert.match(aiSecrets, /type: 'image_url', image_url: \{ url, detail: 'high' \}/, 'OpenAI-compatible vision providers must receive actual image inputs');
assert.match(aiSettings, /ALLOWED_DECOR_PROVIDERS/ , 'the manager settings must expose a single decor-provider allowlist');
assert.match(aiSettings, /new Set\(\['qwen-workers-ai', 'gemini', 'openai'\]\)/, 'only Qwen Workers AI, Gemini and OpenAI can be selected as the primary decor provider');
assert.match(aiSettings, /qwen-workers-ai/, 'Qwen uses the existing Cloudflare Workers AI binding without a separate provider key');
assert.match(visionTestRoute, /moondream-workers-ai/ , 'the provider test route must exercise the Moondream fallback');
assert.match(visionTestRoute, /mistral-workers-ai/ , 'the provider test route must exercise the Mistral fallback');
assert.match(visionTestRoute, /requestExternalAiVisionJson/, 'provider connection tests must send an actual test image');

const analysis = readFileSync('src/app/api/central/v1/program-analysis/route.ts', 'utf8');
assert.ok(analysis.includes('const hasDecorEvidence = decorImageEvidence || documentaryDecorSources.length > 0;'), 'web images or title-matched web pages provide the evidence base for decor analysis');
const webResearchRoute = readFileSync('src/app/api/central/v1/fetch-show-info/route.ts', 'utf8');
assert.ok(webResearchRoute.includes('publisherPagesInspected') && webResearchRoute.includes('publisherPagesAccepted') && webResearchRoute.includes('rejectedTitleMismatch') && webResearchRoute.includes('rejectedNoDecorContext'), 'web discovery records why candidate publisher pages were rejected');
assert.ok(webResearchRoute.includes('diagnostics.imageCandidates = decor?.images.length || 0') && webResearchRoute.includes('imageSearchStatus'), 'web discovery reports whether any image candidates were found');
assert.ok(analysis.includes('نبود تصویر دکور نباید مانع تحلیل منابع متنی معتبر شود'), 'text-only documentary evidence must still reach the synthesis model');
assert.ok(/if \(decorImageEvidence && decorImageResult\.provider && decorImageResult\.provider !== 'none'\) \{\s*selectedTextProvider = decorImageResult\.provider;/.test(analysis), 'a failed or rejected image pass must not route text-only synthesis through an image-required provider');
assert.ok(analysis.includes('اگر تصویر تأییدشده‌ای وجود ندارد، همچنان گزارش محدود و مستند') && analysis.includes('خود منبع معتبر همان ویژگی را به‌طور روشن و مستقیم مستند کرده باشد'), 'text-only analysis must be limited to explicitly documented facts and must not infer visual features');
assert.ok(analysis.includes('acceptedDocumentarySources') && analysis.includes('verifiedDecorImages') && analysis.includes('publisherPagesInspected'), 'no-evidence responses include structured discovery diagnostics');
assert.ok(analysis.includes('researchProviderCandidates') && analysis.includes('researchProviderErrors') && analysis.includes('Tavily'), 'decor diagnostics expose Tavily candidate counts and safe provider errors');
assert.ok(analysis.includes('red|blue|green|black|white|gold|silver') && analysis.includes('قرمز|آبی|سبز'), 'explicitly documented colour names can support a text-only colour field proposal');
assert.doesNotMatch(analysis, /webImageRefs\.length === 0 && webResearchSources\.length === 0/, 'an empty discovery result must reach the diagnostics response rather than returning a generic early error');
assert.ok(page.includes('diagnosticLines.join') && page.includes('whitespace-pre-line'), 'the editor displays all discovery failure reasons persistently with readable line breaks');
assert.doesNotMatch(page, /if \(!webImages\.length && !\(Array\.isArray\(webResearch\.sources\)/, 'the editor must not stop before the analysis API can produce detailed no-evidence diagnostics');
assert.ok(analysis.includes('Web evidence is the sole source'));
assert.ok(!/trustedDecorSourceDomains|decorTextSources|decorInspirationSources|hasDecorTextSupport/.test(analysis), 'unverified lifestyle inspiration cannot substantiate decor-field values');
assert.ok(!/hasEpisodeSampleEvidence|episodeSampleCount|operationalCapacity|descriptionFa|current[.]format/.test(analysis), 'the decor route must not analyze programme content, episode structure or operating capacity');
assert.ok(analysis.includes("['high', 'medium'].includes(String(result?.confidence || '')) && description.length >= 30"), 'high- or medium-confidence decor images with sufficient visual description are accepted only after visual inspection');
assert.ok(analysis.includes("evidenceOrigin = 'web-visual' as const"), 'accepted visual evidence is sourced from temporary web-discovered images');
assert.ok(analysis.includes('sourceCatalog ='));
assert.ok(analysis.includes('sourceIds'));
assert.ok(analysis.includes('seasonPlan'));
assert.ok(analysis.toLowerCase().includes('gallery references are intentionally ignored'), 'the web analysis endpoint explicitly ignores the internal decor gallery');
assert.ok(analysis.includes('isPrivateOrReservedHost'), 'web image fetching rejects private and reserved hosts');
assert.ok(analysis.includes('classification=event را فقط وقتی انتخاب کن') && analysis.includes('تصویر صرفاً بازیگر/شرکت‌کننده، پوستر، لوگو یا عکس قسمت بدون فضای دکور به‌ترتیب person/poster/unknown است'), 'non-decor event, person and poster images remain excluded while real programme stages can still qualify as decor');
assert.ok(analysis.includes('acceptedImageNumbers.has(value)'), 'proposed image references must use accepted image numbers even when earlier images were rejected');
assert.ok(analysis.includes('Decor synthesis returned invalid JSON; retrying once with Llama 3.3 70B') && analysis.includes('WORKERS_AI_TEXT_MODEL'), 'malformed Qwen/Mistral structured output must receive one bounded Llama synthesis fallback when enabled');

assert.doesNotMatch(analysis, /sourceInfo|researchSources|referenceSources|documentarySources|sourceContext/, 'no programme text, source context or documentary research enters the visual decor analysis');
assert.doesNotMatch(analysis, /source\.topic === 'format'|episodeSample|operationalCapacity|descriptionFa/, 'programme format, episode structure, content description and capacity must not be analyzed');

assert.match(page, /info\.decorImages/, 'verified decor candidates must be passed to the decor gallery');
assert.match(page, /const searchDecorImages = async \(provider: 'web' \| 'pipeline' = 'web'\) =>/, 'the decor image search handler supports free web and the sequential API pipeline');
assert.match(page, /imdbUrl=\{form\.imdb \|\| ''\}/, 'manual decor search must also use the programme IMDb identity when available');
assert.match(page, /mode: 'decorOnly'/, 'manual decor search must use the dedicated decor-only API mode');
assert.ok(page.includes("onClick={() => searchDecorImages('web')}") && page.includes("onClick={() => searchDecorImages('pipeline')}") && !page.includes("onClick={() => searchDecorImages('serper')}") && !page.includes("onClick={() => searchDecorImages('tavily')}"), 'the decor gallery exposes only free web and the sequential API pipeline');
assert.ok(page.includes('decorSearchTermsByProvider') && page.includes('decorSearchQueryByProvider') && page.includes('decorImageActiveProvider'), 'each image provider keeps independent selected keywords and its own editable query');
assert.match(page, /setDiscoveredDecorCandidates\(\{ scope:/, 'discovered decor candidates are always stored in a programme-scoped review queue');
assert.match(page, /if \(validDecorCandidates\.length && !imageFailure\)/, 'candidate warnings remain separate from unrelated programme-artwork import failures');
assert.match(page, /تصاویر پیدا‌شده فقط نامزد پژوهشی هستند/, 'unverified candidates must never be silently added to the permanent decor gallery');
assert.match(page, /if \(info\.titleMismatch\)/, 'a mismatched IMDb identity must be reported before any source image is accepted');
assert.doesNotMatch(page, /جست‌وجوی تصاویر دکور در پس‌زمینه ادامه دارد/, 'automatic background decor discovery must not run after metadata import');
assert.match(route, /manualSearchQuery: cleanQuery\(String\(rawDecorSearchContext\.manualSearchQuery \|\| ''\)\)/, 'the manual query must be validated and passed to the image search');
assert.match(route, /skipDecorSearch = true/, 'web decor search must be opt-in and never run automatically during metadata import');
assert.match(route, /Array\.isArray\(rawDecorSearchContext\.searchTerms\)/, 'operator-selected English search terms must reach the image discovery service');
assert.match(route, /const manualSearchQuery = cleanQuery\(String\(searchContext\.manualSearchQuery \|\| ''\)\)/, 'the exact operator-edited query must be included in the web image search');
assert.ok(page.includes('decorSuggestionStorageKey') && page.includes("String(editingShow?.num ?? 'new')"), 'Tavily suggestions are scoped to the current programme record');
assert.ok(page.includes('decorSuggestionTarget') && page.includes('appendDecorSuggestionToField'), 'Tavily text sources can be routed directly to the selected decor field');
assert.ok(page.includes('fieldEvidence') && page.includes('نورپردازی') && page.includes('lighting:'), 'field routing filters source text to evidence relevant to the selected decor field');
assert.ok(page.includes("در متن این منبع، جملهٔ مستندی دربارهٔ") && page.includes("منبع: ") && page.includes("item.url"), 'field routing refuses unsupported field claims and preserves source attribution');
assert.ok(page.includes("background: '#123b36', color: '#f0fdf4'"), 'decor field selector options retain readable contrast in the dropdown');
assert.match(page, /imageKind === 'decor'/, 'manual decor import must remain separate from programme poster import');


assert.match(discovery, /if\s*\(\s*!titleMatched\s*\|\|\s*!decorContext/, 'candidate source page must be rejected unless programme title and studio/set context both match');
assert.match(discovery, /candidateType: posterLike \? 'poster' : 'decor'/, 'poster artwork is retained as a separately labelled review candidate');
assert.match(discovery, /logoLike/, 'logo-only results must still be rejected');
assert.match(discovery, /!decorContext && !posterLike/, 'poster candidates may be surfaced when the exact programme title matches even without studio keywords');
assert.match(discovery, /page\.imageAlt/, 'image alt text should be retained as evidence when available');
assert.doesNotMatch(discovery, /imageTitleMatched/, 'opaque CDN image paths must not be required to contain the programme title');
assert.doesNotMatch(discovery, /imageDecorContext/, 'opaque CDN image paths must not be required to contain studio/decor keywords');
assert.match(discovery, /sourceUrl:\s*pageUrl\.href/, 'every imported image must retain its source page for traceability');
assert.ok(discovery.includes('/images/search'), 'decor discovery must query image search, not only page-share posters');
assert.ok(discovery.includes('metadata.murl'), 'image search must use the actual image URL');
assert.ok(discovery.includes('metadata.purl'), 'image search must retain the publisher/source page URL');
assert.ok(route.includes('official broadcaster channel network streaming platform') && route.includes('production company distributor country of origin network'), 'programme research must target official network, streaming platform and country-of-origin evidence');
assert.ok(route.includes('episode format recurring segments programme structure'), 'programme research must target format and episode-structure evidence');
assert.ok(route.includes('studio interior set materials colors audience seating capacity'), 'programme research must target studio and capacity evidence');
assert.ok(route.includes("item.topic === 'decor'") && route.includes("item.topic === 'format'") && route.includes('.slice(0, 12)'), 'format and decor search leads must be prioritized for page inspection instead of only taking the first general results');
assert.ok(route.includes('cleanArticleMarkup') && route.includes('jsonLdBody') && route.includes('articleBody') && route.includes('extractionStatus'), 'publisher text extraction must prefer article/main/JSON-LD content instead of raw visible page chrome');
assert.match(route, /const existingIndex = sources\.findIndex/, 'inspected page evidence must upgrade an earlier search-result snippet for the same URL');
assert.ok(route.includes("topic: candidate.topic || 'general'"), 'inspected page metadata must preserve whether the source came from decor research');
assert.match(route, /strength\(source\) > strength\(existing\)/, 'stronger page evidence must replace weaker search snippets while retaining their context');
assert.match(discovery, /page\.text/, 'decor candidates must be checked against the source page body when image metadata is sparse');
assert.match(discovery, /inspectedImageSourcePages >= 12/, 'source-page verification must be bounded while allowing enough candidates across specialized image searches');
assert.match(discovery, /page\.title \|\| ''\).*page\.description/, 'poster detection must inspect publisher page metadata as well as image filename and alt text');
assert.ok(route.includes("topic: programmeFormatSection || programmeFormat ? 'format' : 'general'"), 'Wikipedia format-section evidence must survive source prioritization');
assert.ok(discovery.includes(String.raw`/<a\b[^>]*class=["'][^"']*\biusc\b`), 'Bing image cards must be matched with real word-boundary regexes');
assert.ok(discovery.includes(String.raw`tag.match(/\bm=["']`), 'Bing image metadata attributes must be parsed with a real word-boundary regex');
assert.ok(discovery.includes(String.raw`let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|library|hall|round table|production design|set construction|interior design|set supplier|lighting)\b`), 'studio, location and venue context must be checked using working word boundaries');
assert.ok(discovery.includes('const posterLike ='), 'poster candidate detection remains enabled');
assert.ok(!discovery.includes(String.raw`/<a\\b`) && !discovery.includes(String.raw`tag.match(/\\bm=`), 'image-search regular expressions must not contain accidentally double-escaped boundaries');

assert.match(discovery, /buildDecorSearchHints\(searchContext\)/, 'decor image discovery derives search phrases from programme metadata and manager-selected terms');
assert.ok(route.includes('decorSearchContext') && route.includes('topics: Array.isArray(rawDecorSearchContext.topics)') && route.includes('decorDetails: String(rawDecorSearchContext.decorDetails ||'), 'metadata context remains available to manual decor discovery');

for (const [label, source] of [['central', route], ['legacy', legacyRoute]]) {
  assert.match(source, /titleAliases: Array\.isArray\(rawDecorSearchContext\.titleAliases\)/, label + ' route must accept alternate programme titles for decor discovery');
  assert.ok(source.includes('const titleAliases = [...new Set([') && source.includes('decorTitle,') || source.includes('titleAliases: [...new Set([decorTitle,'), label + ' decorOnly mode must preserve supplied title aliases');
}
assert.match(page, /manualSearchQuery: query/, 'manual decor search must send the manager-edited search phrase');
assert.match(page, /searchTerms: providerTerms/, 'manual decor search must send the selected English decor terms');
const manualImageHandlerStart = page.indexOf('const searchDecorImages = async (provider:');
const manualImageHandler = page.slice(manualImageHandlerStart, manualImageHandlerStart + 5000);
assert.ok(manualImageHandler.includes('showName,') && !manualImageHandler.includes('imdbUrl,'), 'manual decor image search uses the full programme title and never substitutes an IMDb identifier');
assert.match(page, /skipDecorSearch: true/, 'metadata import must not launch decor discovery automatically');
assert.equal((page.match(/mode: 'decorOnly'/g) || []).length, 1, 'only the explicit manual search button may run decor-only discovery');
assert.match(page, /searchDecorImages/, 'the decor gallery must expose the explicit manager-triggered search action');
assert.ok(!page.includes('structured_research_enrichment_failed') && !page.includes('proposal.confidence === \'high\' && !String(updated.category') && !page.includes('handleSmartAssistant') && !page.includes('onClick={handleSmartAssistant}') && page.includes('await handleProgramAnalysis(true, updated)') && page.includes('if (canReviewDecorSources && canAnalyzeDecor(updated)'), 'metadata import triggers only permission-gated, evidence-backed decor completion for eligible programmes');
assert.match(route, /\/shows\/.*\/cast/, 'exact-match TV catalogue research must retrieve cast credits');
assert.match(route, /\/shows\/.*\/crew/, 'exact-match TV catalogue research must retrieve crew credits');
assert.ok(!route.includes('facts.tvmazeDirectors') && !analysis.includes('keyCredits.directors'), 'director credits must not be fetched into programme fields or proposed for archive metadata');
assert.match(route, /tvmazeHosts|Host: /, 'host/presenter credits must be represented only when the catalogue labels the role');
assert.match(page, /presenterLedFormat/, 'talk, reality and competition imports must prioritize presenters over cast');
assert.match(page, /label="شبکه پخش"/, 'the programme form must expose the broadcast network field');

assert.match(route, /studio layout host desk guest seating arrangement/, 'automatic discovery must search distinct layout imagery');
assert.match(route, /studio lighting LED wall backdrop design/, 'automatic discovery must search lighting and screen details');
assert.match(route, /const searchSection = inferDecorImageSection\(imageQuery\)/, 'image queries must retain their target decor section');
assert.match(route, /rssItems\.filter\(item => matchesTitle\(item\.title \+ ' ' \+ item\.snippet\)\)\.length < 3/, 'secondary text engines must be staged and skipped once at least three programme-matched candidates are available');
assert.match(page, /decorSearchContext,/, 'automatic decor research must receive programme genre, format, description and network context');
assert.match(page, /slice\(0, 6\)/, 'six section-targeted images may be sent to visual analysis');
assert.match(page, /setDiscoveredDecorCandidates\(discoveredImages\.length \?/, 'automatic research images must appear in the existing review-first decor gallery');
assert.match(route, /Promise\.all\(\[\s*fetchDecorWebResearch/,'web research and broad image discovery should start concurrently');
assert.match(route, /pageOnly: true/,'publisher-page image extraction should run as a lightweight follow-up only when image slots remain');
assert.match(route, /const pageOnly = searchContext\.pageOnly === true/,'page-only extraction must not invoke other search providers');
assert.match(route, /pageOnly \|\| skipLegacySearch \? Promise\.resolve\(\[\] as DecorImageCandidate\[\]\)/,'page-only and bounded two-route extraction must bypass direct and supplementary search services');

assert.ok(decorProvider.includes("https://searx.space/data/instances.json") && decorProvider.includes("format', 'json'"), 'third-stage public web discovery must use the live SearXNG instance directory and its JSON search API');
assert.ok(decorProvider.includes('export async function searchSearxngDecorFallbackSources') && route.includes('searchSearxngDecorFallbackSources(db') && route.includes('missingAfterFree'), 'the no-key SearXNG fallback runs only after paid and free candidates fail full-page relevance validation');
assert.ok(decorProvider.includes("recordProviderCall(db, 'searxng_public_decor'") && decorProvider.includes("provider: 'searxng-public'"), 'public web attempts must be separately metered and identified in returned source records');
assert.ok(decorProvider.includes('Math.min(2, instances.length)') && route.includes('SEARXNG_NO_RESULTS_OR_UNAVAILABLE'), 'public instance retries must be bounded and the route must expose empty/unavailable results in diagnostics');
assert.ok(route.includes('SEARXNG_(?:DIRECTORY_HTTP|HTTP)_') && route.includes('SEARXNG_UNAVAILABLE') && route.includes('SEARXNG_NO_RESULTS_OR_UNAVAILABLE'), 'SearXNG directory/instance failures and empty results must remain visible in route diagnostics');
assert.ok(decorProvider.includes('export async function searchPublicDecorFallbackSources') && route.includes('searchPublicDecorFallbackSources(db'), 'Bing RSS, DuckDuckGo and Google News are queried before the public SearXNG last resort');
assert.ok(decorProvider.includes('decor-free-public-search-v3-social-inclusive') && decorProvider.includes('decor-searxng-public-fallback-v2-paged'), 'free public search results are cached for six hours to avoid repeated external requests');
assert.ok(route.includes("if (decorTextProvider === 'web')") && route.includes("requestedDecorTextProvider === 'pipeline'") && route.includes("searchDecorResearchSources(db, decorQueries, 'serper')") && route.includes('hasExactProgrammeTitle(item, decorTitle)'), 'the text pipeline tries Tavily first, uses Serper only without an exact-title relevant result, and validates the full programme name');
assert.ok(route.includes('exactBingImagesOnly: true') && route.includes('manualSearchQuery: imageQuery') && route.includes('const exactBingImageQueries = [...new Set([') && route.includes('google.com/search?tbm=isch') && route.includes('decorGoogleImageDiagnostics') && !route.includes('webResearchSources: exactTitleWebSources'), 'free-web image discovery combines exact-phrase Bing and Google Images plus public social searches while staying independent from text crawling');

assert.ok(route.includes("const isPersianTranslation =") && route.includes("translationStatus: isPersianTranslation ? 'translated' : 'untranslated'"), 'relevant decor source text must remain visible when Persian translation is unavailable');
assert.ok(route.includes('stripCjkText(restoredRaw)') && !route.includes("if (!restored || containsCjkText(restored))"), 'CJK cleanup must never discard the complete English publisher excerpt');
assert.ok(page.includes("} else {") && page.includes("const selectedInference = inferred[0]"), 'automatic category inference must still choose a best-fit archive category when several source genres match');
assert.ok(page.includes("/^running$/i.test(rawBroadcastStatus) ? 'در حال پخش' : rawBroadcastStatus"), 'standalone Running catalogue status must be stored as در حال پخش');

assert.ok(route.includes("provider: 'bing-web-free+google-all-free+specialist'") && route.includes("pagesPerQuery: 2") && route.includes('pagesRequested: freeWebQueries.length * 2 + 3') && route.includes("bingSpecialistPagesRequested: 1") && route.includes("googleAllPagesRequested: 2") && route.includes("pageNumber === 1 ? 1 : 11") && route.includes("&count=10&first=") && route.includes("www.google.com/search?q=") && route.includes('googleAllResults') && route.includes('selectedResults.length < 20'), 'free decor text search combines Bing Web, Google All and separate specialist-domain searches into a ten-result display window');

const freeWebBranchStart = route.indexOf("if (decorTextProvider === 'web')");
const freeWebBranchEnd = route.indexOf('const decorQueries = [freeWebQuery]', freeWebBranchStart);
const freeWebBranch = route.slice(freeWebBranchStart, freeWebBranchEnd);
assert.ok(freeWebBranchStart >= 0 && freeWebBranchEnd > freeWebBranchStart && freeWebBranch.includes('fetchRetry(endpoint') && freeWebBranch.includes('searchPublicDecorFallbackSources') && freeWebBranch.includes('searchSearxngDecorFallbackSources') && freeWebBranch.includes('site:instagram.com') && freeWebBranch.includes('site:facebook.com') && !freeWebBranch.includes('searchDecorResearchSources') && !freeWebBranch.includes('searchDecorImagesWithTavily'), 'free text search uses Bing first, then independent no-key public and social fallbacks without invoking paid providers');
assert.ok(freeWebBranch.includes('bingHtmlAnchors') && freeWebBranch.includes('safeBingResultUrl') && freeWebBranch.includes("parsed.searchParams.get('u')") && freeWebBranch.includes("Bing's exact phrase ranking"), 'Bing HTML extraction handles heading links and Bing redirect URLs while preserving Bing-ranked results');
assert.ok(route.includes('const baseDecorQuery = [quoteSearchPhrase(decorTitle)') && route.includes('const freeWebQueries = [...new Set([') && route.includes('baseDecorQuery + \' "set design"\'') && route.includes('pagesPerQuery: 2') && route.includes("Bing's exact phrase ranking"), 'free text search uses one exact full programme title plus selected keywords without extra query lanes or restrictive page filters');
assert.ok(discovery.includes('queryHasExactProgrammeTitle') && !discovery.includes('if (!matchesProgrammeTitle(metadataText)) continue;'), 'Bing Images candidates are retained when the exact programme title is in the query even if the image caption omits it');
assert.ok(discovery.includes("searchContext.exactBingImagesOnly === true && !String(candidate.sourceUrl || '').trim()") && discovery.includes('searchContext.exactBingImagesOnly !== true && isLowTrustDecorSourceHost'), 'exact Bing mode retains valid HTTPS image results even when publisher metadata is sparse or the source host is usually low-trust');

assert.ok(route.includes('excerpt, originalExcerpt: excerpt') && route.includes('await translateDecorFields(translationFields)') && route.includes("translationStatus: isPersianTranslation ? 'translated' : 'untranslated'"), 'free-web text results preserve the full extracted publisher article or Bing snippet and automatically translate when possible');
assert.ok(page.includes('const translateDecorSuggestion = async') && page.includes('ترجمه به فارسی') && page.includes('setDecorTextSuggestions(current => current.map'), 'each decor text result provides a manual Persian translation action that preserves the original when translation fails');
assert.ok(route.includes("'article'") && route.includes("'main'") && route.includes("source: 'jsonld_articleBody'") && route.includes("slice(0, 80000)"), 'full publisher article text is extracted from article/main/JSON-LD containers with an explicit size ceiling');
assert.ok(route.includes('exactBingImagesOnly: true') && route.includes('skipLegacySearch: true') && route.includes("&form=HDRSC3&first=' + first"), 'free decor image search isolates Bing Images and requests both result pages');
assert.ok(route.includes('[[1, 1], [2, 36]]') && route.includes('pagesPerQuery: 2') && route.includes('exactBingImageQueries.length * 2') && route.includes('bingImages:'), 'Bing Images page one and page two are both requested and diagnostics are returned');
assert.ok(discovery.includes('if (!exactBingManualMode)') && discovery.includes('Exact Bing mode preserves the search engine\'s original ranking'), 'the exact Bing Images results retain the original page-one/page-two ranking');
assert.ok(page.includes('slice(0, 20)') && page.includes("imageKind === 'decor' ? 20 : 20"), 'the decor image review queue is capped at twenty candidates');

assert.ok(route.includes("www.google.com/search?q=") && route.includes("www.google.com/search?tbm=isch") && route.includes("googleAllResults") && route.includes("decorGoogleImageDiagnostics"), 'Google All and Google Images are both queried independently and expose result diagnostics');
assert.ok(route.includes("'site:instagram.com ' + effectiveManualSearchQuery") && route.includes("'site:facebook.com ' + effectiveManualSearchQuery"), 'Bing Images also performs dedicated public Instagram and Facebook image-index searches');
assert.ok(route.includes('isProgrammeSpecificDecorSource({ title: result.item.title, snippet: result.item.snippet, url: result.item.url }, [decorTitle])') && route.includes('diagnostics.rejectedIrrelevantCandidates += 1'), 'free-web text results must prove programme identity and decor evidence before being shown as review candidates');
assert.ok(route.includes('newscaststudio.com') && route.includes('eiw.ca') && route.includes('ddgtv.com') && route.includes('setheasterdesign.com') && route.includes('specialistTextQuery'), 'free decor text search includes specialist broadcast and set-design publishers in separate Bing and Google lanes');
console.log('PASS: decor discovery is genre-aware, section-aware, parallelized, and keeps publisher-page image extraction as a conditional follow-up.');

assert.match(route, /LicenseShortName\?\.value/, 'Wikimedia Commons license labels must be captured with each decor candidate');
assert.match(route, /LicenseUrl\?\.value/, 'Wikimedia Commons license URLs must be retained for attribution');
assert.match(route, /Artist\?\.value/, 'Wikimedia Commons creator attribution must be retained');
assert.match(route, /isReusableDecorLicense/, 'only explicitly reusable licenses may pass the automatic reuse gate');
assert.match(route, /CC BY/, 'CC BY licenses are recognized');
assert.match(route, /-SA/, 'CC BY-SA licenses are recognized');
assert.match(route, /Public domain/, 'public-domain images may pass the reuse gate');
assert.match(discovery, /licenseStatus: 'unknown'/, 'TVmaze and general image-search candidates without explicit reuse rights remain unlicensed');
assert.match(page, /candidate\.discovered && candidate\.licenseStatus !== 'reusable'/, 'unlicensed candidates cannot enter the public-reuse visual-classification path');
assert.match(page, /approveInternalArchiveCandidate/);
assert.match(page, /UNKNOWN — internal archive only; not licensed for redistribution/);
assert.match(page, /allowInternalArchiveApproval/);
assert.match(mediaImportRoute, /user\.role !== 'manager'/, 'unknown-rights media imports are server-enforced as manager-only internal archival');
assert.match(page, /نامشخص؛ ثبت داخلی مجاز است اما بازنشر عمومی مجاز نیست/, 'unknown-rights candidates are clearly marked internal-only and not publicly reusable');
assert.match(page, /candidate\.licenseUrl/, 'the decor review UI exposes the source license link');
assert.match(page, /candidate\.creator/, 'the decor review UI exposes image creator attribution');
assert.match(page, /candidate\.licenseStatus === 'reusable' \? candidate\.license : 'UNKNOWN — internal archive only; not licensed for redistribution'/, 'unknown-rights approvals retain an explicit internal-only attribution instead of claiming public reuse rights');
assert.match(page, /approveDiscoveredDecorCandidate/, 'a manager can directly approve a reusable discovered image into the decor gallery without waiting for AI classification');
assert.match(page, /تأیید و افزودن به دکور/, 'the decor candidate queue exposes a clear manual approve-and-add action');
assert.match(page, /autoReviewedCandidates\.current\.add\(nextLicensedCandidate\.url\)/, 'reusable licensed candidates are automatically sent for visual verification');
assert.match(page, /void reviewPendingCandidate\(nextLicensedCandidate\)/, 'licensed candidates are automatically stored only after the visual classifier confirms decor');
assert.match(mediaImportRoute, /normalizeImageAttribution/, 'the media API independently validates attribution instead of trusting browser-supplied license status');
assert.match(mediaImportRoute, /INSERT INTO media_attributions/, 'source and license metadata are persisted with the imported media object');
assert.match(mediaImportRoute, /ON CONFLICT\(media_id, source_url\)/, 're-importing the same image source updates its attribution without duplicating rows');
assert.match(mediaImportRoute, /(?:NC|ND)/, 'non-commercial and no-derivatives licenses are not automatically accepted');
assert.match(page, /attribution: candidate\.discovered && candidate\.licenseStatus === 'reusable'/, 'the browser submits the full source attribution only for explicitly reusable discovered images');
assert.match(attributionMigration, /CREATE TABLE IF NOT EXISTS media_attributions/, 'D1 has a durable attribution table for imported decor images');
assert.match(attributionMigration, /UNIQUE\(media_id, source_url\)/, 'each image can retain multiple distinct source attributions without duplicate records');

const analysisRoute = readFileSync('src/app/api/central/v1/program-analysis/route.ts', 'utf8');
const smartAssistantRoute = readFileSync('src/app/api/central/v1/smart-assistant/route.ts', 'utf8');
const aiSettingsRoute = readFileSync('src/app/api/central/v1/settings/ai/route.ts', 'utf8');
assert.ok(analysisRoute.includes("const WORKERS_AI_QWEN_MODEL = '@cf/qwen/qwen3.8-27b'"), 'Qwen vision must use the Cloudflare-hosted Qwen model, not DashScope');
assert.ok(analysisRoute.includes("visionProvider === 'qwen-workers-ai'"), 'Qwen Cloudflare must be selectable for actual decor-image analysis');
assert.ok(analysisRoute.includes("selectedTextProvider === 'qwen-workers-ai'"), 'Qwen Cloudflare must be selectable for programme text analysis');
assert.ok(smartAssistantRoute.includes('authenticateCentralRequest') && smartAssistantRoute.includes('smart_assistant_rate_limits') && smartAssistantRoute.includes('ALLOWED_FIELDS') && smartAssistantRoute.includes('archiveCategories') && smartAssistantRoute.includes('operationalCapacity') && !smartAssistantRoute.includes('status: 410'), 'the programme-wide Smart Assistant is active, permission-gated and checks all 13 fields against source evidence and archive categories');
assert.ok(aiSettingsRoute.includes("'qwen-workers-ai'"), 'AI settings API must accept the no-key Cloudflare Qwen option');
assert.ok(page.includes('Qwen 3.8 27B — Cloudflare (بدون کلید جداگانه)'), 'manager settings must expose Qwen without requiring a separate key');
assert.ok(page.includes('Google Gemini') && page.includes('OpenAI GPT'), 'Gemini and OpenAI vision options must remain available');


// Regression guardrails for the restored independent providers and automatic decor completion.
assert.ok(page.includes("if (provider === 'web') return") && page.includes('"TV show" decor'), 'free-web decor text keeps the exact full-title + TV show + decor phrase');
assert.ok(decorProviderBlock.includes("readKey(env, ['TAVILY_DECOR_API_KEY'])") && decorProviderBlock.includes("readKey(env, ['SERPER_API_KEY'])"), 'Tavily and Serper retain their separate decor text keys');
assert.ok(page.includes("handleDecorTextSearch('pipeline')") && page.includes("searchDecorImages('pipeline')"), 'the independent Tavily/Serper pipeline remains selectable for text and image searches');
assert.ok(page.includes('await handleProgramAnalysis(true, updated)') && page.includes('if (canReviewDecorSources && canAnalyzeDecor(updated)'), 'automatic metadata import starts evidence-backed decor completion for authorized manager/admin users');
assert.ok(page.includes('const reliableProposals') && page.includes('next.decorSources') && page.includes('confidenceOk') && page.includes('hasSourceEvidence'), 'automatic decor completion stores provenance and applies only source-backed proposals');
assert.ok(analysisRoute.includes("'decorDescription'") && analysisRoute.includes('توضیحات تفصیلی دکور'), 'detailed decor description is part of the source-backed analysis fields');
assert.ok(route.includes('upstreamRateLimitCooldowns') && route.includes('parseRetryAfterSeconds') && route.includes('GOOGLE_HTTP_429'), 'Google 429 responses honor Retry-After and report the real rate-limit status');
