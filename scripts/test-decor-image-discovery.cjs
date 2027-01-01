#!/usr/bin/env node
/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const route = readFileSync('src/app/api/central/v1/fetch-show-info/route.ts', 'utf8');
const legacyRoute = readFileSync('src/app/api/fetch-show-info/route.ts', 'utf8');
const page = readFileSync('src/app/page.tsx', 'utf8');
const specialistRoute = readFileSync('src/app/api/central/v1/decor-specialist-research/route.ts', 'utf8');
const mediaImportRoute = readFileSync('src/app/api/central/v1/media/import-image/route.ts', 'utf8');
const attributionMigration = readFileSync('migrations/0015_media_attributions.sql', 'utf8');
const sourceReviewRoute = readFileSync('src/app/api/central/v1/decor-source-reviews/route.ts', 'utf8');
const sourceReviewMigration = readFileSync('migrations/0020_decor_source_reviews.sql', 'utf8');
const researchProviders = readFileSync('src/lib/research-provider-orchestrator.ts', 'utf8');
const decorTextSourceStart = researchProviders.indexOf('function isAllowedDecorTextSource(');
const decorTextSourceEnd = researchProviders.indexOf('\n}', decorTextSourceStart) + 2;
const decorTextSourceGuard = researchProviders.slice(decorTextSourceStart, decorTextSourceEnd);
const decorImageProviderStart = researchProviders.indexOf('export async function searchDecorImagesWithTavily(');
const decorImageProviderEnd = researchProviders.indexOf('function isAllowedDecorTextSource(', decorImageProviderStart);
const decorImageProvider = researchProviders.slice(decorImageProviderStart, decorImageProviderEnd);


const start = route.indexOf('async function fetchDecorImage(');
const end = route.indexOf('\n/**\n * Collect independent', start);
assert.ok(start >= 0 && end > start, 'decor image discovery function must exist');
const discovery = route.slice(start, end);
const legacyStart = legacyRoute.indexOf('async function fetchDecorImage(');
const legacyEnd = legacyRoute.indexOf('\n/**\n * Collect independent', legacyStart);
assert.ok(legacyStart >= 0 && legacyEnd > legacyStart, 'legacy decor image discovery function must exist');
assert.equal(legacyRoute.slice(legacyStart, legacyEnd), discovery, 'legacy and central APIs must use identical decor discovery and poster-separation logic');
assert.doesNotMatch(discovery, /lookup\/shows\?imdb=|search\/shows\?q=|static\.tvmaze\.com/, 'episode stills must never be placed in the decor gallery');
assert.match(discovery, /Episode stills are not automatically accepted as decor, but may be/, 'episode stills may enter a clearly-labelled review queue when their source proves programme and set context');
assert.match(discovery, /celebrityTraitorsQuery && franchiseAndLocation/, 'franchise-level Ardross Castle coverage must match the Celebrity Traitors UK edition');
assert.match(route, /fetchDecorImage\(info\.title \|\| nameQuery, String\(info\.imdbUrl/, 'the exact IMDb ID must be passed into decor discovery for name-based imports');
assert.ok(route.includes(String.raw`match(/\btt\d+\b/i)`), 'IMDb URLs must be parsed with working word-boundary expressions');
assert.match(discovery, /if\s*\(\s*!titleMatched\s*\|\|\s*!decorContext/, 'candidate source page must be rejected unless programme title and studio/set context both match');
assert.match(discovery, /matchesProgrammeTitle\(titleText \+ ' ' \+ description\)/, 'Commons matching must tolerate edition and region suffixes');
assert.match(discovery, /const titleMatched = matchesProgrammeTitle\(evidenceText\)/, 'publisher-page evidence uses the shared tolerant title matcher');
assert.match(discovery, /posterLike/, 'explicit posters and logos must be rejected');
assert.match(discovery, /page\.imageAlt/, 'image alt text should be retained as evidence when available');
assert.doesNotMatch(discovery, /imageTitleMatched/, 'opaque CDN image paths must not be required to contain the programme title');
assert.doesNotMatch(discovery, /imageDecorContext/, 'opaque CDN image paths must not be required to contain studio/decor keywords');
assert.ok(decorTextSourceStart >= 0 && decorTextSourceEnd > decorTextSourceStart, 'décor text source allowlist must exist');
assert.match(researchProviders, /BLOCKED_DECOR_TEXT_SOURCE_HOSTS = new Set\(\[/, 'social platforms must be explicitly excluded from décor text research');
for (const domain of ['instagram.com', 'facebook.com', 'fb.com', 'tiktok.com', 'x.com', 'twitter.com', 'threads.net', 'pinterest.com']) {
  assert.ok(researchProviders.includes("'" + domain + "'"), 'décor text research must block social source ' + domain);
}
assert.match(decorTextSourceGuard, /isSocialNetwork/);
assert.match(decorTextSourceGuard, /!isSocialNetwork/, 'social sources must be excluded from text research');
assert.ok(researchProviders.includes('decor-free-public-search-v4-text-social-excluded::'), 'old social-inclusive text-search cache entries must not be reused');
assert.doesNotMatch(decorImageProvider, /isAllowedDecorTextSource/, 'the separate image-search path must remain able to discover public Instagram/Facebook images');
const lowTrustGuardStart = route.indexOf('function isLowTrustDecorSourceHost(');
const lowTrustGuardEnd = route.indexOf('/**', lowTrustGuardStart);
const lowTrustGuard = route.slice(lowTrustGuardStart, lowTrustGuardEnd);
assert.ok(lowTrustGuard.includes('instagram.com') && lowTrustGuard.includes('facebook.com'),
  'web décor research must reject social-network publisher pages');
assert.match(route, /isPrivateOrReservedHost\(pageUrl\.hostname\) \|\| isLowTrustDecorSourceHost\(pageUrl\.hostname\)/,
  'initial publisher URLs must reject social-network hosts');
assert.match(route, /isPrivateOrReservedHost\(finalUrl\.hostname\) \|\| isLowTrustDecorSourceHost\(finalUrl\.hostname\)/,
  'redirect destinations must also reject social-network hosts');
const decorProviderStart = researchProviders.indexOf('export async function searchDecorResearchSources(');
const decorProviderFlow = researchProviders.slice(decorProviderStart);
assert.match(route, /const requestedTextProvider = \['serper', 'tavily', 'firecrawl'\]/);
assert.match(route, /searchDecorResearchSources\(db, providerQueries, decorTextProvider\)/,
  'the selected décor text provider must be sent to its independent server-side path');
assert.match(decorProviderFlow, /const isSerper = selectedProvider === 'serper'/);
assert.match(decorProviderFlow, /SERPER_API_KEY/);
assert.match(decorProviderFlow, /TAVILY_DECOR_API_KEY/);
assert.match(decorProviderFlow, /callSerper\(serperKey, query \+ ' -site:instagram\.com -site:facebook\.com', page\)/, 'Serper décor text research must exclude Instagram/Facebook');
assert.match(decorProviderFlow, /callTavilyDecorText\(tavilyKey, queries\[index\]\)/);
assert.match(page, /decorTextProvider/);
assert.ok(!route.includes('function isSocialDecorTextSourceHost(') && !route.includes('function safeFreeWebResultUrl(') && !route.includes("decorTextProvider === 'web'"), 'the free Google/Bing décor text engine must stay removed while image discovery remains separate');
assert.ok(researchProviders.includes("callTavily(apiKey, query, [], ['instagram.com', 'facebook.com']"), 'Tavily décor text search must exclude Instagram/Facebook at request time');
assert.ok(researchProviders.includes("excludeDomains: ['instagram.com', 'facebook.com'"), 'Firecrawl décor text search must exclude Instagram/Facebook at request time');
assert.ok(researchProviders.includes('-site:instagram.com -site:facebook.com'), 'Serper décor text research must exclude Instagram/Facebook');
assert.ok(researchProviders.includes("const tavilyKey = readKey(env, ['TAVILY_SEARCH_API_KEY'])"), 'general Tavily research must use only the dedicated search key');
assert.ok(researchProviders.includes('const generalKey = dedicatedSearchKey;') && researchProviders.includes('const decorImageKey = legacyGeneralKey || dedicatedDecorImageKey;'), 'Tavily usage reporting must keep general-search and image-key attribution separate');
assert.ok(researchProviders.includes("readKey(env, ['TAVILY_DECOR_IMAGE_API_KEY', 'TAVILY_API_KEY'])"), 'TAVILY_API_KEY must be the primary image-search key');
assert.ok(route.includes('function cleanDecorTextQuery') && route.includes("replace(/دکور/g, ' ')") && route.includes('manualTextQuery: cleanDecorTextQuery') && route.includes('textKeywords.slice(0, 12).map((value: unknown) => cleanDecorTextQuery'), 'decor text terms must omit the Persian word دکور');
assert.ok(decorProviderStart >= 0, 'independent Serper/Tavily décor text provider flow must remain testable');
assert.match(discovery, /sourceUrl:\s*pageUrl\.href/, 'every imported image must retain its source page for traceability');
assert.ok(discovery.indexOf('const rawManualSearchQuery =') < discovery.indexOf('for (const titleVariant of titleVariantsToSearch)'), 'the manager query must be normalized and title-scoped before broad Commons discovery');
assert.ok(page.includes("useState<'tavily' | 'serper' | 'firecrawl' | 'newscaststudio'>('tavily')") && page.includes("['firecrawl', 'Firecrawl Images']") && !page.includes("['web', 'وب آزاد · Bing و منابع عمومی']"), 'the image search UI must expose independent Tavily, Serper, Firecrawl and direct NewscastStudio engines while removing free web/Bing');
assert.match(route, /requestedImageProvider = \['tavily', 'serper', 'firecrawl', 'newscaststudio'\]/, 'the API must accept Firecrawl as an independent image provider');
assert.ok(decorImageProvider.includes("readKey(env, ['FIRECRAWL_API_KEY'])") && decorImageProvider.includes("'FIRECRAWL_NOT_CONFIGURED'"), 'Firecrawl image search must use its own secret and report a missing key without anonymous requests');
assert.ok(route.includes(": 'tavily';") && route.includes("if (mode === 'decorOnly') {") && !route.includes("requestedImageProvider !== 'web'"), 'the central image-search API must default to a supported image provider and never route decorOnly requests to the free web engine');
assert.ok(route.includes('const sourceMatched = !staleCacheCandidate && (directVerifiedSources.has(sourceUrl)') && route.includes('sourcePageNotInspected') && route.includes('verificationStatus') && route.includes('sourceMatchedCount') && route.includes('sourcePagesInspected'), 'direct NewscastStudio gallery pages may be source-verified, while other image candidates retain explicit review states and unique-page inspection limits.');
assert.ok(route.includes('providerErrors: [...(providerImages.providerErrors || []), ...newscastStudioErrors]') && page.includes('const providerError = String(diagnostics.error || providerErrors[0] || \'\')'), 'image provider HTTP failures must reach the UI instead of being silently reported as zero search results.');
assert.ok(page.includes('صفحهٔ منبع تطبیق شد؛ تصویر نیازمند بررسی بصری') && page.includes('verificationReason'), 'the gallery must distinguish a matched source page from a visually approved décor photograph.');
assert.ok(page.includes('این مسیر کلید نمی‌خواهد') && page.includes('جست‌وجوی زندهٔ NewscastStudio مسدود بود'), 'NewscastStudio failures must be described as key-free publisher-egress limitations, not missing API credentials.');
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
const newscastAdapterStart = route.indexOf('async function fetchNewscastStudioDecorImages(');
const newscastAdapterEnd = route.indexOf('async function fetchDirectSpecialistDecorSources(', newscastAdapterStart);
const newscastAdapter = route.slice(newscastAdapterStart, newscastAdapterEnd);
const newscastHelper = readFileSync('src/lib/newscaststudio-decor-search.ts', 'utf8');
assert.ok(newscastAdapter.includes('searchNewscastStudioDecorImages(titleVariants)') && newscastHelper.includes("'https://www.newscaststudio.com/?s=' + encodeURIComponent(primary)") && newscastHelper.includes("provider: 'newscaststudio-direct'"), 'NewscastStudio must be queried directly by programme name without a search API key.');
assert.ok(newscastHelper.includes('extractNewscastStudioGalleryImages') && newscastHelper.includes('inspectNewscastStudioPage'), 'NewscastStudio gallery pages must be opened and their individual set photographs extracted, not just the page thumbnail.');
assert.ok(directAdapters.includes('ddgtv.com/our-work/') && directAdapters.includes('tvs.com.tr/en'), 'other specialist publisher adapters remain independently available.');
assert.ok(directAdapters.includes('setheasterdesign.com/work/') && directAdapters.includes('michaelgilldesigns.com/gallery/') && directAdapters.includes('jackmorton.com/work?search='), 'Seth Easter, Michael Gill and Jack Morton must have direct source adapters');
assert.ok(directAdapters.includes('fenhagendesign.com/') && directAdapters.includes('studiozier.com/tv-set-design/') && directAdapters.includes('mediastyles.de/en/television/'), 'Fenhagen, Studio Zier and Mediastyles must have direct source adapters');
assert.ok(directAdapters.includes('scottfleary.com/portfolios/') && directAdapters.includes('behance.net/search/projects') && directAdapters.includes('pinterest.com/search/pins/'), 'Scott Fleary, Behance and Pinterest must have direct source adapters');
assert.ok(directAdapters.includes('AbortSignal.timeout(4800)') && directAdapters.includes('AbortSignal.timeout(5200)'), 'direct source adapters must have bounded timeouts');
assert.ok(route.includes('const newscastStudioPromise = fetchNewscastStudioDecorImages(queryVariants)') && route.includes('const directSpecialistPromise = fetchDirectSpecialistDecorSources(') && route.includes('const duckDuckGoPromise = fetchDuckDuckGoDecorSources('), 'NewscastStudio, specialist publishers and DuckDuckGo must run as independent key-free image lanes.');
assert.ok(route.includes('for (const candidate of newscastStudioResults) addCandidate(candidate)'), 'NewscastStudio images enter the same deduplicated review gallery.');
assert.ok(route.includes('fetchNewscastStudioDecorImages(imageNames)') && route.includes('const [providerImages, newscastStudioDirectImages] = await Promise.all([') && route.includes('searchStaleNewscastStudioGalleryImages(db, imageNames)'), 'NewscastStudio must be a selectable key-free publisher image engine, with a same-source cached gallery used only when direct egress is blocked.');
const directGalleryCacheStart = researchProviders.indexOf('export async function searchStaleNewscastStudioGalleryImages');
const directGalleryCacheEnd = researchProviders.indexOf('async function callFirecrawlDecorText', directGalleryCacheStart);
const directGalleryCache = researchProviders.slice(directGalleryCacheStart, directGalleryCacheEnd);
assert.ok(route.includes('storeNewscastStudioDirectGalleryImages') && specialistRoute.includes('storeNewscastStudioDirectGalleryImages') &&
  directGalleryCache.includes("hashQuery('newscaststudio-direct-gallery-v1::' + identity)") &&
  directGalleryCache.includes("item?.provider || '') !== 'newscaststudio-direct'") &&
  !directGalleryCache.includes('readCachedNewscastStudioItems'),
  'NewscastStudio may reuse only its own direct-search cache; its selectable image engine must never read Firecrawl, Serper or Tavily cache entries.');
assert.ok(route.includes("const requestedImageProvider = ['tavily', 'serper', 'newscaststudio']") && route.includes("requestedImageProvider === 'newscaststudio'") && !route.includes("const requestedImageProvider = ['tavily', 'serper', 'firecrawl']"), 'NewscastStudio must occupy one of the three selectable image engines instead of being mixed into every Tavily/Serper search or requiring a Firecrawl image key.');
assert.ok(route.includes('newscastStudioImages.slice(0, 4)') && route.includes('.slice(0, 8);') && route.includes('sourcePageCache.size'), 'the décor gallery is capped at eight images and repeated source-page verification is cached per URL.');
assert.ok(page.includes("useState<'tavily' | 'serper' | 'newscaststudio'>('tavily')"), 'Tavily, Serper and direct NewscastStudio remain the three independent image engines.');
assert.ok(route.includes('for (const candidate of directSpecialistResults) addCandidate(candidate)') && route.includes('for (const candidate of duckDuckGoResults) addCandidate(candidate)'), 'direct source results must enter the same reviewed candidate gallery');
assert.ok(route.includes("console.info('[fetch-show-info] decor_source_results'"), 'source-level result counts must be observable in Worker logs');
const decorResearchStart = route.indexOf('async function fetchDecorWebResearch');
const decorResearchEnd = route.indexOf('async function fetchDecorImage', decorResearchStart);
const decorResearchBlock = route.slice(decorResearchStart, decorResearchEnd);
assert.ok(decorResearchBlock.includes('searchDecorResearchSources(db, queries.slice(0, 3), provider)') &&
  decorResearchBlock.includes('Promise.all([selectedProvider]') &&
  decorResearchBlock.includes("selectedProvider: 'serper' | 'tavily' | 'firecrawl'") &&
  !decorResearchBlock.includes("['tavily', 'serper', 'firecrawl']") &&
  !decorResearchBlock.includes('news.google.com/rss/search') &&
  !decorResearchBlock.includes('www.bing.com/search?format=rss'),
  'documentary text research must call only the explicitly selected keyed provider and must not fan out to Firecrawl or free Google News/Bing RSS');
assert.ok(discovery.includes('searchContext.webResearchSources') && discovery.includes('researchPageCandidates'), 'inspected documentary pages must also be used to discover their published studio stills');
assert.ok(discovery.includes(".slice(0, 7)"), 'fast-mode web image search must run multiple independent title-specific queries rather than only one query per candidate slot');
assert.ok(discovery.includes("'television studio set'") && discovery.includes('behind the scenes studio'), 'fast-mode image search must include independent studio, production-design and behind-the-scenes query variants');

assert.ok(discovery.includes('await Promise.all(imageQueryBatch.map(async (imageQuery) =>'), 'image searches run concurrently in bounded batches');
assert.ok(discovery.includes('const openverseSearchPromise = (async () => {') && discovery.includes('const openverseResults = await openverseSearchPromise;') && discovery.includes('openverseResults.push({'), 'Openverse runs concurrently but is appended after higher-priority specialist and Bing candidates');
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
assert.ok(route.includes('behind the scenes production design set designer'), 'decor research must include behind-the-scenes and set-design sources');
assert.ok(route.includes('site:housebeautiful.com decor set interior filming location') && route.includes('site:goodhomesmagazine.com decor set interior') && route.includes('site:graziadaily.co.uk set decor interior design'), 'decor research must inspect the named secondary sources as inspiration, not documentary proof');
assert.ok(route.includes('Ardross Castle interiors set design') && route.includes('round table room library hall set'), 'Traitors research must include the actual filming location and signature rooms');
assert.ok(route.includes('site:architecturaldigest.com OR site:rts.org.uk'), 'decor research must query specialist design publications');
assert.ok(route.includes('curatedDecorPages') && route.includes('a74089504/the-traitors-home-decor-castle-inspired-details') && route.includes('the-traitors-ardross-castle'), 'Celebrity Traitors research must inspect curated House Beautiful inspiration and Architectural Digest production-design references');
assert.ok(route.includes('site:aputure.com lighting designer'), 'decor research must query specialist lighting case studies');
assert.ok(route.includes("item.topic === 'decor'") && route.includes("item.topic === 'format'") && route.includes('.slice(0, 12)'), 'format and decor search leads must be prioritized for page inspection instead of only taking the first general results');
assert.match(route, /visibleText = extractPublisherArticleText\(html\)/, 'publisher text must come from semantic article extraction rather than flattened whole-page HTML');
assert.match(route, /const existingIndex = sources\.findIndex/, 'inspected page evidence must upgrade an earlier search-result snippet for the same URL');
assert.ok(route.includes("topic: candidate.topic || 'general'"), 'inspected page metadata must preserve whether the source came from decor research');
assert.match(route, /strength\(source\) > strength\(existing\)/, 'stronger page evidence must replace weaker search snippets while retaining their context');
assert.match(discovery, /page\.text/, 'decor candidates must be checked against the source page body when image metadata is sparse');
assert.match(discovery, /inspectedImageSourcePages >= 12/, 'source-page verification must be bounded while allowing enough candidates across specialized image searches');
assert.match(discovery, /page\.title \|\| ''\).*page\.description/, 'poster detection must inspect publisher page metadata as well as image filename and alt text');
assert.ok(route.includes("topic: programmeFormatSection || programmeFormat ? 'format' : 'general'"), 'Wikipedia format-section evidence must survive source prioritization');
assert.ok(route.includes("maxCandidates: mode === 'decorResearch' ? (decorResearch?.strategy === 'long_running_timeline' ? 3 : 2) : 20"), 'manual decor discovery must expose a bounded twelve-candidate review gallery');
assert.ok(discovery.includes(String.raw`/<a\b[^>]*class=["'][^"']*\biusc\b`), 'Bing image cards must be matched with real word-boundary regexes');
assert.ok(discovery.includes(String.raw`tag.match(/\bm=["']`), 'Bing image metadata attributes must be parsed with a real word-boundary regex');
assert.ok(discovery.includes(String.raw`let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|library|hall|round table|production design|production designer|interior design|set supplier|lighting)\b`), 'studio, location and venue context must be checked using working word boundaries');
assert.ok(discovery.includes(String.raw`const posterLike = /\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art)\b`), 'poster rejection must use working word boundaries');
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
assert.equal(toRegExp(posterLiteral).test('The Last Leg official poster /poster.jpg'), true, 'poster artwork must be rejected');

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
assert.ok(analysis.includes('if (decorImageEvidence && decorImageResult.provider && decorImageResult.provider !== \'none\') selectedTextProvider = decorImageResult.provider;'), 'a failed or rejected image pass must not route text-only synthesis through an image-required provider');
assert.ok(analysis.includes('اگر تصویر تأییدشده‌ای وجود ندارد، همچنان گزارش محدود و مستند') && analysis.includes('خود منبع معتبر همان ویژگی را به‌طور روشن و مستقیم مستند کرده باشد'), 'text-only analysis must be limited to explicitly documented facts and must not infer visual features');
assert.ok(analysis.includes('acceptedDocumentarySources') && analysis.includes('verifiedDecorImages') && analysis.includes('publisherPagesInspected'), 'no-evidence responses include structured discovery diagnostics');
assert.ok(analysis.includes('red|blue|green|black|white|gold|silver') && analysis.includes('قرمز|آبی|سبز'), 'explicitly documented colour names can support a text-only colour field proposal');
assert.doesNotMatch(analysis, /webImageRefs\.length === 0 && webResearchSources\.length === 0/, 'an empty discovery result must reach the diagnostics response rather than returning a generic early error');
assert.ok(page.includes('diagnosticLines.join') && page.includes('whitespace-pre-line'), 'the editor displays all discovery failure reasons persistently with readable line breaks');
assert.doesNotMatch(page, /if \(!webImages\.length && !\(Array\.isArray\(webResearch\.sources\)/, 'the editor must not stop before the analysis API can produce detailed no-evidence diagnostics');
assert.ok(analysis.includes('Web evidence is the sole source'));
assert.ok(!/trustedDecorSourceDomains|decorTextSources|decorInspirationSources|hasDecorTextSupport/.test(analysis), 'unverified lifestyle inspiration cannot substantiate decor-field values');
assert.ok(!/hasEpisodeSampleEvidence|episodeSampleCount|operationalCapacity|descriptionFa|current[.]format/.test(analysis), 'the decor route must not analyze programme content, episode structure or operating capacity');
assert.ok(analysis.includes("classification === 'decor' && result?.confidence === 'high' && description.length >= 45"), 'a clear high-confidence decor image from the web is accepted only after visual inspection');
assert.ok(analysis.includes("evidenceOrigin = 'web-visual' as const"), 'accepted visual evidence is sourced from temporary web-discovered images');
assert.ok(analysis.includes('sourceCatalog ='));
assert.ok(analysis.includes('sourceIds'));
assert.ok(analysis.includes('seasonPlan'));
assert.ok(analysis.toLowerCase().includes('gallery references are intentionally ignored'), 'the web analysis endpoint explicitly ignores the internal decor gallery');
assert.ok(analysis.includes('isPrivateOrReservedHost'), 'web image fetching rejects private and reserved hosts');
assert.ok(analysis.includes('classification را به‌ترتیب event/person/poster/unknown قرار بده'), 'non-decor event, person and poster images remain excluded');
assert.ok(analysis.includes('acceptedImageNumbers.has(value)'), 'proposed image references must use accepted image numbers even when earlier images were rejected');
assert.ok(analysis.includes('Decor synthesis returned invalid JSON; retrying once with Llama 3.3 70B') && analysis.includes('WORKERS_AI_TEXT_MODEL'), 'malformed Qwen/Mistral structured output must receive one bounded Llama synthesis fallback when enabled');

assert.doesNotMatch(analysis, /sourceInfo|researchSources|referenceSources|documentarySources|sourceContext/, 'no programme text, source context or documentary research enters the visual decor analysis');
assert.doesNotMatch(analysis, /source\.topic === 'format'|episodeSample|operationalCapacity|descriptionFa/, 'programme format, episode structure, content description and capacity must not be analyzed');

assert.match(page, /info\.decorImages/, 'verified decor candidates must be passed to the decor gallery');
assert.match(page, /const searchDecorImages = async \(\) =>/, 'decor discovery must start only from the explicit search control');
assert.match(page, /imdbUrl=\{form\.imdb \|\| ''\}/, 'manual decor search must also use the programme IMDb identity when available');
assert.match(page, /mode: 'decorOnly'/, 'manual decor search must use the dedicated decor-only API mode');
assert.match(page, /onClick=\{searchDecorImages\}/, 'the decor search button must be the only UI trigger for web discovery');
assert.match(page, /useState\(\(\) => imageKind === 'decor' \? \[showName, \.\.\.defaultDecorTerms\]/, 'the search field must be prefilled from the programme name and default English set-design terms');
assert.match(page, /setDiscoveredDecorCandidates\(\{ scope:/, 'discovered decor candidates are always stored in a programme-scoped review queue');
assert.match(page, /if \(validDecorCandidates\.length && !imageFailure\)/, 'candidate warnings remain separate from unrelated programme-artwork import failures');
assert.match(page, /تصاویر پیدا‌شده فقط نامزد پژوهشی هستند/, 'unverified candidates must never be silently added to the permanent decor gallery');
assert.match(page, /if \(info\.titleMismatch\)/, 'a mismatched IMDb identity must be reported before any source image is accepted');
assert.doesNotMatch(page, /جست‌وجوی تصاویر دکور در پس‌زمینه ادامه دارد/, 'automatic background decor discovery must not run after metadata import');
assert.match(route, /manualSearchQuery: cleanQuery\(String\(rawDecorSearchContext\.manualSearchQuery \|\| ''\)\)/, 'the manual query must be validated and passed to the image search');
assert.match(route, /skipDecorSearch = true/, 'web decor search must be opt-in and never run automatically during metadata import');
assert.match(route, /Array\.isArray\(rawDecorSearchContext\.searchTerms\)/, 'operator-selected English search terms must reach the image discovery service');
assert.match(route, /const rawManualSearchQuery = cleanQuery\(String\(searchContext\.manualSearchQuery \|\| ''\)\)/, 'the exact operator-edited query must be validated before title scoping');
assert.ok(discovery.includes('queryVariants[0]') && discovery.includes('titleAlreadyIncluded') && discovery.includes('effectiveManualSearchQuery'), 'every generated image query must retain the complete programme title');
assert.ok(discovery.includes('[[1, 1], [2, 36]]') && discovery.includes("'&form=HDRSC3&first=' + first"), 'Bing Images must scan the first and second result pages');
assert.ok(discovery.includes('site:instagram.com') && discovery.includes('site:facebook.com'), 'Bing Images must include separate public Instagram and Facebook discovery queries');
assert.ok(discovery.includes("provider: 'bing-images'") && discovery.includes('approvedSocialBingResult'), 'title-verified Instagram/Facebook Bing image candidates must survive fast-mode low-trust filtering');
assert.match(page, /international_decor_image_candidate: 0/, 'assistant source context must retain decor image evidence before lower-priority snippets');
assert.match(page, /sources\.sort\(\(a: any, b: any\) => sourceRank\(a\) - sourceRank\(b\)\)/, 'topic-based source priority must remain in force after structured evidence is appended');
assert.match(page, /imageKind === 'decor'/, 'manual decor import must remain separate from programme poster import');


assert.match(discovery, /if\s*\(\s*!titleMatched\s*\|\|\s*!decorContext/, 'candidate source page must be rejected unless programme title and studio/set context both match');
assert.match(discovery, /posterLike/, 'explicit posters and logos must be rejected');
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
assert.match(route, /visibleText = extractPublisherArticleText\(html\)/, 'publisher text must come from semantic article extraction rather than flattened whole-page HTML');
assert.match(route, /const existingIndex = sources\.findIndex/, 'inspected page evidence must upgrade an earlier search-result snippet for the same URL');
assert.ok(route.includes("topic: candidate.topic || 'general'"), 'inspected page metadata must preserve whether the source came from decor research');
assert.match(route, /strength\(source\) > strength\(existing\)/, 'stronger page evidence must replace weaker search snippets while retaining their context');
assert.match(discovery, /page\.text/, 'decor candidates must be checked against the source page body when image metadata is sparse');
assert.match(discovery, /inspectedImageSourcePages >= 12/, 'source-page verification must be bounded while allowing enough candidates across specialized image searches');
assert.match(discovery, /page\.title \|\| ''\).*page\.description/, 'poster detection must inspect publisher page metadata as well as image filename and alt text');
assert.ok(route.includes("topic: programmeFormatSection || programmeFormat ? 'format' : 'general'"), 'Wikipedia format-section evidence must survive source prioritization');
assert.ok(discovery.includes(String.raw`/<a\b[^>]*class=["'][^"']*\biusc\b`), 'Bing image cards must be matched with real word-boundary regexes');
assert.ok(discovery.includes(String.raw`tag.match(/\bm=["']`), 'Bing image metadata attributes must be parsed with a real word-boundary regex');
assert.ok(discovery.includes(String.raw`let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming|location|villa|castle|house|room|kitchen|ballroom|library|hall|round table|production design|production designer|interior design|set supplier|lighting)\b`), 'studio, location and venue context must be checked using working word boundaries');
assert.ok(discovery.includes(String.raw`const posterLike = /\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art)\b`), 'poster rejection must use working word boundaries');
assert.ok(!discovery.includes(String.raw`/<a\\b`) && !discovery.includes(String.raw`tag.match(/\\bm=`), 'image-search regular expressions must not contain accidentally double-escaped boundaries');

assert.match(discovery, /buildDecorSearchHints\(searchContext\)/, 'decor image discovery derives search phrases from programme metadata and manager-selected terms');
assert.ok(route.includes('decorSearchContext') && route.includes('topics: Array.isArray(rawDecorSearchContext.topics)') && route.includes('decorDetails: String(rawDecorSearchContext.decorDetails ||'), 'metadata context remains available to manual decor discovery');

for (const [label, source] of [['central', route], ['legacy', legacyRoute]]) {
  assert.match(source, /titleAliases: Array\.isArray\(rawDecorSearchContext\.titleAliases\)/, label + ' route must accept alternate programme titles for decor discovery');
  assert.match(source, /titleAliases: \[\.\.\.new Set\(\[decorTitle, \.\.\.\(Array\.isArray\(decorSearchContext\.titleAliases\)/, label + ' decorOnly mode must preserve supplied title aliases');
}
assert.match(page, /manualSearchQuery: query/, 'manual decor search must send the manager-edited search phrase');
assert.match(page, /searchTerms: decorSearchTerms/, 'manual decor search must send the selected English decor terms');
assert.match(page, /imdbUrl,/, 'manual decor search must use the programme IMDb identity when available');
assert.match(page, /skipDecorSearch: true/, 'metadata import must not launch decor discovery automatically');
assert.equal((page.match(/mode: 'decorOnly'/g) || []).length, 1, 'only the explicit manual search button may run decor-only discovery');
assert.match(page, /searchDecorImages/, 'the decor gallery must expose the explicit manager-triggered search action');
assert.ok(!page.includes('structured_research_enrichment_failed') && !page.includes('proposal.confidence === \'high\' && !String(updated.category'), 'metadata import must not run background AI field proposals; only the explicit decor-analysis action may call the AI model');
assert.match(route, /\/shows\/.*\/cast/, 'exact-match TV catalogue research must retrieve cast credits');
assert.match(route, /\/shows\/.*\/crew/, 'exact-match TV catalogue research must retrieve crew credits');
assert.ok(!route.includes('facts.tvmazeDirectors') && !analysis.includes('keyCredits.directors'), 'director credits must not be fetched into programme fields or proposed for archive metadata');
assert.match(route, /tvmazeHosts|Host: /, 'host/presenter credits must be represented only when the catalogue labels the role');
assert.match(page, /presenterLedFormat/, 'talk, reality and competition imports must prioritize presenters over cast');
assert.match(page, /label="شبکه پخش"/, 'the programme form must expose the broadcast network field');

console.log('PASS: decor discovery accepts title-verified set/location candidates for review, rejects explicit poster/logo artwork, and keeps decor separate from programme posters.');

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
assert.match(page, /async function requestImportedImage\(url: string, attribution\?: Record<string, unknown>\)/, 'the shared image-import helper accepts source attribution metadata');
assert.match(page, /if \(attribution\) form\.set\('attribution', JSON\.stringify\(attribution\)\)/, 'the optimized multipart import forwards attribution metadata to the server');
assert.match(page, /requestImportedImage\(candidate\.url, candidate\.discovered && candidate\.licenseStatus === 'reusable' \? \{\s*sourceUrl: candidate\.sourceUrl,\s*license: candidate\.license,\s*licenseUrl: candidate\.licenseUrl,\s*creator: candidate\.creator,\s*date: candidate\.date,\s*\} : undefined\)/, 'the automatic visual-review path submits full source attribution only for explicitly reusable discovered images');
assert.match(page, /license: candidate\.licenseStatus === 'reusable' \? candidate\.license : 'UNKNOWN — internal archive only; not licensed for redistribution'/, 'manual approval preserves the distinction between reusable and internal-only source rights');
assert.match(attributionMigration, /CREATE TABLE IF NOT EXISTS media_attributions/, 'D1 has a durable attribution table for imported decor images');
assert.match(attributionMigration, /UNIQUE\(media_id, source_url\)/, 'each image can retain multiple distinct source attributions without duplicate records');

const analysisRoute = readFileSync('src/app/api/central/v1/program-analysis/route.ts', 'utf8');
const smartAssistantRoute = readFileSync('src/app/api/central/v1/smart-assistant/route.ts', 'utf8');
const aiSettingsRoute = readFileSync('src/app/api/central/v1/settings/ai/route.ts', 'utf8');
assert.ok(analysisRoute.includes("const WORKERS_AI_QWEN_MODEL = '@cf/qwen/qwen3.8-27b'"), 'Qwen vision must use the Cloudflare-hosted Qwen model, not DashScope');
assert.ok(analysisRoute.includes("visionProvider === 'qwen-workers-ai'"), 'Qwen Cloudflare must be selectable for actual decor-image analysis');
assert.ok(analysisRoute.includes("selectedTextProvider === 'qwen-workers-ai'"), 'Qwen Cloudflare must be selectable for programme text analysis');
assert.ok(smartAssistantRoute.includes('این مسیر قدیمی غیرفعال است') && smartAssistantRoute.includes('status: 410'), 'the legacy programme-wide Smart Assistant endpoint is disabled in favour of decor-only analysis');
assert.ok(aiSettingsRoute.includes("'qwen-workers-ai'"), 'AI settings API must accept the no-key Cloudflare Qwen option');
assert.ok(page.includes('Qwen 3.8 27B — Cloudflare (بدون کلید جداگانه)'), 'manager settings must expose Qwen without requiring a separate key');
assert.ok(page.includes('Google Gemini') && page.includes('OpenAI GPT'), 'Gemini and OpenAI vision options must remain available');

assert.ok(specialistRoute.includes("Promise.allSettled((['tavily', 'serper', 'firecrawl'] as const)") && specialistRoute.includes('searchDecorResearchSources(db, providerQueries, provider)') && specialistRoute.includes('Promise.allSettled(directSources.map') && specialistRoute.includes("domain: 'newscaststudio.com'") && specialistRoute.includes("domain: 'studioa.thetvroom.com'") && specialistRoute.includes("domain: 'tvtechnology.com'"), 'the three keyed search providers and remaining direct specialist publishers must execute independently in parallel; one failure must not stop the others');
assert.match(specialistRoute, /searchDirectSite\(source, titleVariants\[0\] \|\| showName\)/, 'each direct publisher receives the complete programme title in its own site search');
assert.ok(specialistRoute.includes('url.hostname === source.domain') && specialistRoute.includes("url.hostname.endsWith('.' + source.domain)") && specialistRoute.includes('finalUrl.hostname === item.source.domain') && specialistRoute.includes("item.source.domain))) return null"), 'direct search results and inspected pages must stay on the exact specialist publisher domain');
assert.ok(specialistRoute.includes('.slice(0, 18)') && specialistRoute.includes('Promise.allSettled(preliminary.map') && specialistRoute.includes("provider: 'direct-site-search'"), 'ranked publisher candidates must be inspected in a bounded parallel batch across direct sources');
assert.ok(specialistRoute.includes('identityTitle') && specialistRoute.includes('identityBody') && specialistRoute.includes('identitySnippet'), 'programme identity may be grounded in the page title, main article text or provider snippet');
assert.ok(specialistRoute.includes('const accepted = directTitleEvidence || (directBodyEvidence && (namedProductionCredit || hasConcreteDetail))') && specialistRoute.includes('reviewCandidates'), 'a programme-specific page needs direct title evidence or a programme-linked body sentence with local design support; weaker matching pages remain available for human review');
assert.match(specialistRoute, /return NextResponse\.json\(\{\s*found: true/, 'specialist research returns the highest-ranked candidate only after all providers and inspected pages have been compared');
assert.match(specialistRoute, /extractEvidenceFields\(text \+ ' ' \+ item\.candidate\.snippet\)/, 'specialist field suggestions must be grounded in cleaned publisher text and provider evidence');
assert.match(specialistRoute, /\['spaceType'/, 'specialist search extracts explicit execution-space evidence');
assert.match(specialistRoute, /\['colorMood'/, 'specialist search extracts explicit visual-mood evidence');
assert.ok(page.includes('needsManualReview') && page.includes('هیچ فیلدی به‌صورت خودکار تغییر نکرده است') && page.includes('صفحات ناقصِ حفظ‌شده برای بررسی دستی') && page.includes('specialistDecorResult.reviewCandidates'), 'incomplete programme-specific sources remain visible for human review and cannot auto-fill fields');
assert.match(page, /handleSpecialistDecorResearch/, 'the existing programme form must expose the specialist decor action');
assert.match(page, /جست‌وجوی تخصصی دکور از آرشیو طراحان صحنه/, 'the specialist decor section label must remain stable');
assert.match(page, /جست‌وجوی خودکار اطلاعات و تصاویر دکور/, 'the specialist decor action label must remain stable');
assert.match(page, /setForm\(current =>/, 'specialist suggestions must merge into the latest form state');
assert.match(page, /if \(!String\(\(current as any\)\[field\] \|\| ''\)\.trim\(\)\)/, 'specialist suggestions must never overwrite fields populated while the search was running');
assert.ok(page.includes("getCentralApiUrl('translate')"), 'the publisher excerpt must use the configured central Worker Persian translation path before filling decor fields');
assert.match(page, /next\.decorDescription = translatedDecorDescription/, 'translated evidence populates detailed decor description');
assert.match(page, /handleSpecialistDecorResearch\(updated, \{ silent: true \}/, 'automatic metadata import starts specialist research with the resolved programme name');
assert.match(sourceReviewMigration, /CREATE TABLE IF NOT EXISTS decor_source_reviews/, 'source review history migration is present for fresh QA deployments');
assert.match(sourceReviewRoute, /user\.role !== 'manager' && user\.role !== 'admin'/, 'only managers and admins may review uncertain research sources');
assert.ok(sourceReviewRoute.includes('approved_for_recheck') && sourceReviewRoute.includes('rejected'), 'source review API records approve-for-recheck and reject decisions');
assert.match(sourceReviewRoute, /ON CONFLICT\(show_name, source_url\) DO UPDATE/, 'repeat reviews update the same programme/source decision');
assert.match(page, /reviewDecorSourceCandidate/, 'programme form exposes source review actions');
assert.ok(page.includes('تأیید برای بررسی مجدد') && page.includes('رد منبع'), 'uncertain sources can be explicitly approved for recheck or rejected');

