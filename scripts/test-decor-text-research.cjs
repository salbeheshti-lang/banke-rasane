/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const research = read('src/app/api/central/v1/fetch-show-info/route.ts');
const optimizer = read('src/app/api/central/v1/optimize-decor-text/route.ts');
const page = read('src/app/page.tsx');
const providers = read('src/lib/research-provider-orchestrator.ts');
const specialist = read('src/app/api/central/v1/decor-specialist-research/route.ts');
const sourcePreview = read('src/app/api/central/v1/decor-source-preview/route.ts');

assert.ok(research.includes('const exactTitleQuery = \'"\' + titleQuery + \'"\''), 'Every décor text query must preserve the complete programme title as a quoted phrase.');
assert.ok(research.includes('site:newscaststudio.com') && research.includes('site:setdesign.tv') &&
  research.includes('site:scottfleary.com') && research.includes('site:consortiumstudios.com'),
  'one independent search lane must explicitly target specialist television set-design publishers and production studios while retaining the complete programme title');
assert.ok(research.includes('function isProgrammeSpecificDecorTextSource') &&
  research.includes('function cleanDecorPublisherText') &&
  research.includes('const titleEvidence = normalizeDecorResearchText') &&
  research.includes('directTitleEvidence') && research.includes('directBodyEvidence') &&
  research.includes('concreteDesignDetails') && research.includes('faculty') && research.includes('metacritic\\.com'),
  'text-only décor research requires programme identity plus direct set-design evidence, rejects credits/biographies, and keeps image verification independent.');
assert.ok(research.includes('isProgrammeSpecificDecorTextSource({') && research.includes('isProgrammeSpecificDecorSource({'), 'text search may be more permissive while image source verification retains its stricter independent validator.');
const textValidator = research.slice(research.indexOf('function isProgrammeSpecificDecorTextSource'), research.indexOf('async function translateDecorFields'));
assert.ok(textValidator.includes('directTitleEvidence || (directBodyEvidence && (namedProductionCredit || concreteDesignDetails >= 2))') &&
  textValidator.includes('metacritic\\.com') && textValidator.includes('scad\\.edu'),
  'a direct programme set-design title is sufficient; otherwise require contextual design evidence, while known review and academic profile pages remain review-only.');
assert.ok(research.includes('expand(?:s|ed|ing)?') && research.includes('(?:set|studio|stage)'), 'programme-specific reporting about expanding or building the show set remains discoverable by the sentence-aware décor cleaner.');
const contentExtractor = read('src/lib/publisher-content-extractor.ts');
assert.ok(research.includes('extractPublisherArticleText(html)') && contentExtractor.includes('PRIMARY_CONTENT_CLASS') && contentExtractor.includes('NON_CONTENT_TAGS') && contentExtractor.includes('PAGE_CHROME_CLASS'), 'publisher pages must be reduced to semantic article/main content before décor relevance checks.');
assert.ok(research.includes('cleanDecorPublisherText(entry.pageText)') && research.includes('cleanDecorPublisherText(entry.pageText).slice(0, 2200)'),
  'publisher navigation, advertisement blocks and malformed placeholders are cleaned before translation and source display.');
assert.ok(specialist.includes("import { extractPublisherArticleText } from '@/lib/publisher-content-extractor'") && specialist.includes('return extractPublisherArticleText(html)'), 'the specialist text-search lane must use the same semantic article extractor as the automatic source lane.');
assert.ok(specialist.includes("{ name: 'NewscastStudio / SetStudio', domain: 'newscaststudio.com'") && specialist.includes("{ name: 'The TV Room · Studio A', domain: 'studioa.thetvroom.com'") && specialist.includes("{ name: 'TV Technology', domain: 'tvtechnology.com'") && specialist.includes('Promise.allSettled(directSources.map') && specialist.includes('const directTitleEvidence = identityTitle && directDesignClaim.test') && specialist.includes('matchesProgramIdentity(sentence, titleVariants) && directDesignClaim.test(sentence)') && specialist.includes('const accepted = directTitleEvidence || (directBodyEvidence && (namedProductionCredit || hasConcreteDetail))') && specialist.includes('reviewCandidates') && specialist.includes('extractPublisherText') && specialist.includes("searchNewscastStudioDecorText(titleVariants)") && specialist.includes('directPublisherFallbackReviews') && specialist.includes('searchUrl: endpoints[0]') && specialist.includes("['tavily', 'serper', 'firecrawl'] as const") && specialist.includes('searchDecorResearchSources(db, providerQueries, provider)') && specialist.includes('providerDiagnostics') && !specialist.includes('TAVILY_API_KEY') && !specialist.includes('SERPER_API_KEY') && !specialist.includes('FIRECRAWL_API_KEY'), 'specialist décor research runs three isolated keyed provider jobs plus direct publisher searches, while retaining manual-review candidates and keeping credentials in the shared orchestrator.');
assert.ok(page.includes('needsManualReview') && page.includes('هیچ فیلدی به‌صورت خودکار تغییر نکرده است') && page.includes('صفحات ناقصِ حفظ‌شده برای بررسی دستی') && page.includes('specialistDecorResult.reviewCandidates'), 'incomplete programme-specific sources remain visible for human review and cannot auto-fill fields');
assert.ok(page.includes('providerDiagnostics') && page.includes('providerStatusParts') && page.includes('specialistDecorResult.providerStatus'), 'the form shows each provider key/result/error and NewscastStudio status even when no candidate is accepted');
assert.ok(page.includes('handleSpecialistDecorResearch(updated, { silent: true })') && page.includes('await handleIndependentQwenDecorAnalysis(updated);') && !page.includes('const researchedForm = await handleAutomaticDecorResearch(updated);'), 'automatic programme import uses the specialist research endpoint and keeps independent Qwen analysis separate from the manual selected-provider flow.');
assert.ok(specialist.includes("const networkName = String(body?.networkName || '').trim().slice(0, 120)") &&
  specialist.includes('const networkTerm = networkName ?') &&
  page.includes("networkName: researchForm.source || ''"),
  'the décor research extension must reuse the broadcaster/network already extracted by the existing program import, while preserving the title-only query.'
);
const browserFetch = read('src/lib/publisher-browser-fetch.ts');
assert.ok(
  specialist.includes("{ name: 'TVS WorkHouse', domain: 'tvs.com.tr'") &&
  specialist.includes("'tvsworkhouse.com'") &&
  specialist.includes("{ name: 'Broadcast Design International', domain: 'bdistudio.net'") &&
  specialist.includes("'broadcastdesign.com'") &&
  specialist.includes("{ name: 'Scena', domain: 'scenapro.com'") &&
  specialist.includes("{ name: 'Broadcast Management Group', domain: 'broadcastmgmt.com'") &&
  specialist.includes("{ name: 'SMODE', domain: 'smode.io'") &&
  specialist.includes("SOURCES.flatMap(source => 'domains' in source ? source.domains : [source.domain])") &&
  specialist.includes("sourceMatchesHost(entry, url.hostname)") &&
  specialist.includes("sourceMatchesHost(item.source, finalUrl.hostname)"),
  'the existing specialist décor search must target TVS WorkHouse, BDI, Scena, BMG and SMODE, including their official domain aliases, and validate publisher hosts.'
);
assert.ok(
  specialist.includes('const providerFallbackReviewRows = [...candidateMap.values()]') &&
  specialist.includes('publisher blocks automated extraction') &&
  specialist.includes('...providerFallbackReviewRows'),
  'exact-programme specialist search hits remain available for manual review when a publisher page cannot be fetched; search snippets never become confirmed décor facts.'
);
assert.ok(
  browserFetch.includes("'tvs.com.tr'") &&
  browserFetch.includes("'tvsworkhouse.com'") &&
  browserFetch.includes("'bdistudio.net'") &&
  browserFetch.includes("'broadcastdesign.com'") &&
  browserFetch.includes("'scenapro.com'") &&
  browserFetch.includes("'broadcastmgmt.com'") &&
  browserFetch.includes("'smode.io'"),
  'the allowlisted publisher fetch must permit the newly added specialist décor sources.'
);
assert.ok(!research.includes('tokens.filter(token => evidence.includes(token))'), 'Partial token overlap must not identify an unrelated programme.');
assert.ok(research.includes('employmentListing') && research.includes('vacanc(?:y|ies)'), 'Job listings must be rejected as décor evidence.');
assert.ok(research.includes("entry.status === 'full_text' && entry.url && isProgrammeSpecificDecorTextSource") && research.includes("entry.status === 'full_text'"), 'keyed-provider text results are accepted only after full publisher text is read and the text-specific programme relevance check passes.');
assert.ok(research.includes("entry.status === 'full_text'"), 'Paid-provider results are accepted only after full publisher text is available.');
assert.ok(research.includes('searchDecorResearchSources(db, providerQueries, decorTextProvider)') && research.includes('provider: decorTextProvider === \'serper\'') && !research.includes("decorTextProvider === 'web'"), 'The independent décor text search uses only keyed Tavily/Serper/Firecrawl providers and reports the selected provider.');

assert.ok(optimizer.includes('current.sources') && optimizer.includes('usedSourceUrls'), 'The dedicated décor optimizer must consume source evidence and return source attribution.');
assert.ok(optimizer.includes('preservationFallbacks') && optimizer.includes('usedSourceUrls') && optimizer.includes('عدم انتساب روشن به منبع'), 'Unattributed model text must fall back to the existing text rather than fail the entire optimization request.');
assert.ok(optimizer.includes('evidenceNumbers') && optimizer.includes('numericTokens(descriptionFa)') && optimizer.includes('numericTokens(summary)'), 'Unsupported new numeric claims must be rejected field-by-field while preserving the original field.');
assert.ok(optimizer.includes('decor-text-optimization'), 'Décor text optimization must have separate usage telemetry.');
assert.ok(!optimizer.includes('@cf/qwen/'), 'The source-text optimizer must not replace the dedicated Qwen décor-analysis model.');

assert.ok(page.includes("getCentralApiUrl('optimize-decor-text')"), 'The UI must call the dedicated décor text optimizer.');
const automaticResearchStart = page.indexOf('const handleAutomaticDecorResearch');
const automaticResearchEnd = page.indexOf('const appendDecorSuggestionToField', automaticResearchStart);
const automaticResearchBlock = page.slice(automaticResearchStart, automaticResearchEnd);
assert.ok(automaticResearchStart >= 0 && automaticResearchEnd > automaticResearchStart &&
  automaticResearchBlock.includes("getCentralApiUrl('optimize-decor-text')") &&
  automaticResearchBlock.includes('sources: uniqueSources.slice(0, 12)') &&
  automaticResearchBlock.includes('usedSourceUrls') &&
  !automaticResearchBlock.includes('const sourceBlocks') &&
  automaticResearchBlock.includes('متن خام وارد فیلدها نشد'),
  'automatic research must optimize only accepted source evidence into Persian décor prose and never dump raw publisher pages into summary/description');

assert.ok(page.includes('const compact = index >= 4'), 'The first four accepted décor sources must keep their current full-card presentation; later accepted suggestions are compact.');
assert.ok(page.includes('translatedTitle') && page.includes('titleRows') && page.includes('titleMarkers') && page.includes('translateFieldsToPersianInBrowser({ combinedDecorTitles }'), 'Manual-review candidate titles must be translated to Persian automatically in a bounded batch.');
assert.ok(page.includes('uniqueSources.slice(4)') && page.includes("translatedTitleByKey['source_' + (index - 4)]") && page.includes("translatedTitleByKey['review_' + index]"), 'Accepted décor suggestions after the first four and manual-review candidates must have Persian-translated titles.');
assert.ok(page.includes('decorCandidatePreviews[item.url]') && page.includes("loadDecorCandidateText({ title: String(item.title || item.url)"), 'Opening a compact accepted suggestion must fetch and display the publisher text on demand.');
assert.ok(page.includes('!expanded && canReview') && page.includes('canReview ? ('), 'Only managers and authorized admins may fetch full candidate text or insert it into décor fields.');

assert.ok(page.includes("getCentralApiUrl('decor-source-preview')") && page.includes('loadDecorCandidateText'), 'Opening a review candidate title must fetch its publisher text on demand.');
assert.ok(page.includes('افزودن متن به خلاصه دکور') && page.includes('افزودن متن به توضیحات دکور'), 'Managers/admins can explicitly choose whether reviewed candidate text goes into the décor summary or detailed description.');
assert.ok(sourcePreview.includes("import { extractPublisherArticleText } from '@/lib/publisher-content-extractor'") &&
  sourcePreview.includes("import { fetchPublisherPage } from '@/lib/publisher-browser-fetch'") &&
  sourcePreview.includes("await fetchPublisherPage(url.href") &&
  sourcePreview.includes("redirect: 'follow'") &&
  sourcePreview.includes('samePublisherHost') &&
  sourcePreview.includes("contentType.includes('text/html')") &&
  sourcePreview.includes("source: 'publisher-direct'") &&
  sourcePreview.includes("user.role !== 'manager'") &&
  sourcePreview.includes("hasCentralPermission(user, 'edit_shows')") &&
  !sourcePreview.includes('api.firecrawl.dev') &&
  !sourcePreview.includes('FIRECRAWL_API_KEY'),
  'The source-preview endpoint must fetch and extract publisher HTML directly, validate redirects/content type, enforce manager/admin edit permission, and remain independent of Firecrawl.');

assert.ok(page.includes('بهینه‌سازی متن دکور با منابع') && page.includes('تأیید و اعمال متن'), 'The UI must provide a reviewable optimization preview and explicit apply action.');
assert.ok(page.includes('decorTextSuggestions.filter'), 'Only accepted search results may be sent to the optimizer.');
assert.ok(providers.includes('selectedProvider') && providers.includes('searchDecorResearchSources'), 'Text search providers remain selected/independent rather than being merged with Qwen analysis.');
assert.ok(providers.includes("const cacheVersion = 'v13'"), 'Serper cache is versioned to discard stale empty/rejected results after the search fix.');
assert.ok(providers.includes('decor-free-public-search-v4-text-social-excluded::'), 'Free web text search cache is versioned to exclude Instagram/Facebook.');
assert.ok(providers.includes("'instagram.com', 'facebook.com'") && providers.includes('-site:instagram.com -site:facebook.com'), 'Text providers must exclude Instagram/Facebook.');
assert.ok(research.includes('isLowTrustDecorSourceHost'), 'The web-text source validator must reject Instagram/Facebook.');
assert.ok(providers.includes('SERPER_IMAGE_HTTP_') && providers.includes('providerErrors.push(message.match(/SERPER_IMAGE_') && providers.includes("decor-images-' + selectedProvider + '-v5::"), 'Serper image HTTP failures must be surfaced and stale empty-image cache entries invalidated.');
assert.ok(providers.includes('SERPER_DECOR_API_KEY') && providers.includes('SERPER_DECOR_IMAGE_API_KEY'), 'dedicated Serper décor text and image credentials take precedence over the shared search key when configured.');
assert.ok(page.includes('const providerErrors = Array.isArray(diagnostics.providerErrors)') && page.includes('خطای سرویس:'), 'Serper text provider failures must be visible instead of appearing as an ordinary zero-result search.');

const directTextSearch = read('src/lib/newscaststudio-decor-text-search.ts');
const directTextTest = read('scripts/test-newscaststudio-decor-text.mjs');
assert.ok(research.includes("import { searchNewscastStudioDecorText } from '@/lib/newscaststudio-decor-text-search'") &&
  research.includes('Provider lanes are strictly independent') &&
  research.includes('const directTextSearch = {') &&
  research.includes('requestBody?.directPublisherOnly === true'),
  'the selected paid text provider and direct NewscastStudio search must be separate request lanes.');
assert.ok(page.includes('directPublisherOnly: true') &&
  page.includes('جست‌وجوی مستقیم NewscastStudio') &&
  page.includes('setDecorTextReviewCandidates(reviews)'),
  'the dedicated NewscastStudio control must call only its own direct publisher endpoint and show manual-review candidates.');
assert.ok(directTextSearch.includes('https://www.newscaststudio.com/?s=') && directTextSearch.includes('/wp-json/wp/v2/search?search=') &&
  directTextSearch.includes("sourceType: 'newscaststudio-direct'") &&
  directTextSearch.includes('extractPublisherArticleText') &&
  directTextSearch.includes('page_unavailable') &&
  !directTextSearch.includes('TAVILY_API_KEY') &&
  !directTextSearch.includes('SERPER_API_KEY') &&
  !directTextSearch.includes('FIRECRAWL_API_KEY'),
  'the direct text lane must search NewscastStudio itself, extract publisher text, and require no paid provider credentials.');
assert.ok(directTextTest.includes('blocked publisher pages are never promoted') &&
  directTextTest.includes('never sends paid-provider credentials') &&
  directTextTest.includes('unrelated programme galleries'),
  'the direct source has deterministic no-token, source-attribution, unrelated-programme and blocked-page tests.');

const decorResearchRoute = read('src/app/api/central/v1/fetch-show-info/route.ts');
assert.ok(decorResearchRoute.includes('const publisherEvidenceTitle = (entry: any)') &&
  decorResearchRoute.includes('re?captcha') &&
  decorResearchRoute.includes('title: entry.item.title || publisherEvidenceTitle(entry)'),
  'anti-bot interstitial page titles must not overwrite the original search-result title used to validate programme-specific décor evidence');
assert.ok(decorResearchRoute.includes('programmeIdentityVariants') &&
  decorResearchRoute.includes('const isReviewableDecorCandidate = (entry: any) => mentionsProgramme(entry) && hasDecorContext(entry)') &&
  decorResearchRoute.includes('rejectedInspected = inspected.filter(entry => !relevantInspected.includes(entry) && isReviewableDecorCandidate(entry))') &&
  decorResearchRoute.includes('rawCandidates.slice(inspected.length).filter(isReviewableDecorCandidate)'),
  'manual review must require both programme identity and décor context, excluding unrelated shows and generic theatre/video results');
assert.ok(decorResearchRoute.includes("normalized.replace(/^the\\s+/, '')") &&
  decorResearchRoute.includes("normalized.replace(/\\b(\\p{L}+)\\s+s\\b/gu, '$1s')"),
  'programme identity matching may normalize a missing English article or apostrophe, but must not use loose partial-token overlap');

assert.ok(providers.includes('const isGalleryPage = /^\\/setstudio\\//i.test(parsed.pathname)') && providers.includes('titleEvidence.includes(identity)'), 'cached gallery image candidates must name the exact programme in the gallery title, not merely mention it as another show\'s inspiration.');
assert.ok(providers.includes('readCachedNewscastStudioItems') &&
  providers.includes('selectedProvider: \'firecrawl\' | \'serper\' | \'tavily\'') &&
  providers.includes('provider: staleCache ? \'firecrawl-stale-cache\' : \'firecrawl-decor\'') &&
  providers.includes('staleCache: true') &&
  providers.includes('if (!result.staleCache)') &&
  providers.includes('readCachedNewscastStudioItems(db, [programmeTitle], selectedProvider)') &&
  providers.includes('searchStaleNewscastStudioGalleryImages'),
  'each text provider may reuse only its own exact-programme NewscastStudio cache, clearly marked stale and review-only; no cross-provider fallback is allowed.');
assert.ok(decorResearchRoute.includes("const staleCacheItem = (item as any).staleCache === true") &&
  decorResearchRoute.includes("entry.status === 'stale_cache'") &&
  decorResearchRoute.includes('newscastStudioStaleCacheResults') &&
  decorResearchRoute.includes('!staleCacheCandidate && (directVerifiedSources.has(sourceUrl)'),
  'stale NewscastStudio excerpts and images must remain explicitly review-only and must never be counted as fresh direct publisher verification.');
assert.ok(decorResearchRoute.includes("requestBody?.clientTranslates === true") &&
  decorResearchRoute.includes('translationDeferredToClient: clientTranslates') &&
  (page.match(/clientTranslates: true/g) || []).length >= 3,
  'décor text UI flows must defer Google GTX translation to the browser to avoid exhausting the Worker subrequest budget.');

const sourcePreviewRoute = read('src/app/api/central/v1/decor-source-preview/route.ts');
assert.ok(sourcePreviewRoute.includes("cached ? 6500 : 1800") &&
  sourcePreviewRoute.includes("previewKind: cached ? 'stale_cached_extraction' : 'search_excerpt'") &&
  sourcePreviewRoute.includes("reason,") &&
  sourcePreviewRoute.includes("PUBLISHER_FETCH_FAILED") &&
  sourcePreviewRoute.includes('استخراج قبلی است و تازه نیست') &&
  !sourcePreviewRoute.includes('FIRECRAWL_NOT_CONFIGURED') &&
  !sourcePreviewRoute.includes('api.firecrawl.dev'),
  'previous publisher excerpts must be distinguished from fresh search snippets, labeled stale, and returned by a Firecrawl-independent direct-fetch fallback.');
assert.ok(page.includes("'stale_cached_extraction'") &&
  page.includes('استخراج ذخیره‌شدهٔ قبلی؛ تازه نیست و فقط برای بررسی است') &&
  page.includes('fallbackTranslation'),
  'cached NewscastStudio preview must be visibly labeled stale and translated to Persian before manual use.');

console.log('Décor text research and optimizer contracts passed.');
