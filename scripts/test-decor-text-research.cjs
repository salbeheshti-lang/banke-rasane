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
const qwen = read('src/app/api/central/v1/decor-ai-analysis/route.ts');

assert.ok(research.includes('const exactTitleQuery = \'"\' + titleQuery + \'"\''), 'Every décor text query must preserve the complete programme title as a quoted phrase.');
assert.ok(research.includes('function isProgrammeSpecificDecorTextSource') && research.includes('const titleEvidence = normalizeDecorResearchText') && research.includes('return designEvidence;'), 'text-only décor research restores the previously working exact programme-name plus explicit design-evidence threshold.');
assert.ok(research.includes('isProgrammeSpecificDecorTextSource({') && research.includes('isProgrammeSpecificDecorSource({'), 'text search may be more permissive while image source verification retains its stricter independent validator.');
const textValidator = research.slice(research.indexOf('function isProgrammeSpecificDecorTextSource'), research.indexOf('async function translateDecorFields'));
assert.ok(!textValidator.includes('detailCount >= 2') && !textValidator.includes('namedProductionEvidence'), 'the over-restrictive multi-dimension and designer-credit gates remain removed from text acceptance while image verification stays strict.');
assert.ok(research.includes('const titleEvidence = normalizeDecorResearchText') && research.includes('const bodyEvidence = normalizeDecorResearchText') && research.includes('return designEvidence;'), 'programme-specific sources are accepted with exact title/alias matching plus explicit décor evidence, without the over-strict multi-detail threshold.');
assert.ok(research.includes('expand(?:s|ed|ing)?') && research.includes('\\bset\\b'), 'programme-specific reporting about expanding or building the show set is accepted as explicit décor evidence, including the Devil’s Plan 1,000-pyeong set expansion report.');
assert.ok(!textValidator.includes('detailCount >= 2') && !textValidator.includes('namedProductionEvidence'), 'the over-restrictive multi-dimension and designer-credit gates remain removed from text acceptance while the separate image validator remains strict.');
assert.ok(specialist.includes('const directProgrammeDesign =') && specialist.includes('const concreteDetail =') && specialist.includes('!directProgrammeDesign || !concreteDetail'), 'specialist image research keeps its independent strict programme-and-design evidence gate unchanged.');
assert.ok(
  ['newscaststudio.com', 'rts.org.uk', 'tvbeurope.com', 'bbc.co.uk', 'itv.com', 'channel4.com', 'skygroup.sky']
    .every(domain => specialist.includes(`domain: '${domain}'`)),
  'specialist décor research must include trusted broadcast-design journalism, the professional TV body, and official broadcaster sources without removing existing design-firm sources.',
);
assert.ok(specialist.includes('stained[- ]glass') && specialist.includes('LED tile') && specialist.includes('architectural columns?') && specialist.includes('alcoves?'), 'specialist publisher evidence accepts documented television-set details such as stained glass, LED tiles, architectural columns and alcoves.');
assert.ok(page.includes('researchEvidence: activePublisherEvidence') && page.includes('specialistResearch.evidence') && qwen.includes('specialistPublisherEvidence') && qwen.includes('sourceContext.specialistPublisherUrl'), 'the accepted specialist publisher excerpt and source URL must be passed directly into independent Qwen décor analysis as grounded evidence.');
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
assert.ok(page.includes('بهینه‌سازی متن دکور با منابع') && page.includes('تأیید و اعمال متن'), 'The UI must provide a reviewable optimization preview and explicit apply action.');
assert.ok(page.includes('decorTextSuggestions.filter'), 'Only accepted search results may be sent to the optimizer.');
assert.ok(providers.includes('selectedProvider') && providers.includes('searchDecorResearchSources'), 'Text search providers remain selected/independent rather than being merged with Qwen analysis.');
assert.ok(providers.includes("selectedProvider === 'serper' ? 'v11'"), 'Serper cache is versioned to discard stale empty/rejected results after the search fix.');
assert.ok(providers.includes('decor-free-public-search-v4-text-social-excluded::'), 'Free web text search cache is versioned to exclude Instagram/Facebook.');
assert.ok(providers.includes("'instagram.com', 'facebook.com'") && providers.includes('-site:instagram.com -site:facebook.com'), 'Text providers must exclude Instagram/Facebook.');
assert.ok(research.includes('isLowTrustDecorSourceHost'), 'The web-text source validator must reject Instagram/Facebook.');
assert.ok(providers.includes('SERPER_IMAGE_HTTP_') && providers.includes('providerErrors.push(message.match(/SERPER_IMAGE_') && providers.includes("decor-images-' + selectedProvider + '-v4::"), 'Serper image HTTP failures must be surfaced and stale empty-image cache entries invalidated.');
assert.ok(providers.includes('SERPER_DECOR_API_KEY') && providers.includes('SERPER_DECOR_IMAGE_API_KEY'), 'dedicated Serper décor text and image credentials take precedence over the shared search key when configured.');
assert.ok(page.includes('const providerErrors = Array.isArray(diagnostics.providerErrors)') && page.includes('خطای سرویس:'), 'Serper text provider failures must be visible instead of appearing as an ordinary zero-result search.');

const decorResearchRoute = read('src/app/api/central/v1/fetch-show-info/route.ts');
assert.ok(decorResearchRoute.includes('programmeIdentityVariants') &&
  decorResearchRoute.includes('const rejectedInspected = inspected.filter(entry => !relevantInspected.includes(entry) && mentionsProgramme(entry))') &&
  decorResearchRoute.includes('rawCandidates.slice(inspected.length).filter(mentionsProgramme)'),
  'manual review must preserve only candidates that actually mention the requested programme, excluding unrelated shows and generic theatre/video results');
assert.ok(decorResearchRoute.includes("normalized.replace(/^the\\s+/, '')") &&
  decorResearchRoute.includes("normalized.replace(/\\b(\\p{L}+)\\s+s\\b/gu, '$1s')"),
  'programme identity matching may normalize a missing English article or apostrophe, but must not use loose partial-token overlap');

console.log('Décor text research and optimizer contracts passed.');
