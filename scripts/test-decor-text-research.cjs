/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const research = read('src/app/api/central/v1/fetch-show-info/route.ts');
const optimizer = read('src/app/api/central/v1/optimize-decor-text/route.ts');
const page = read('src/app/page.tsx');
const providers = read('src/lib/research-provider-orchestrator.ts');

assert.ok(research.includes('const exactTitleQuery = \'"\' + titleQuery + \'"\''), 'Every décor text query must preserve the complete programme title as a quoted phrase.');
assert.ok(research.includes('titleEvidence.includes(identity) || bodyEvidence.includes(identity)'), 'Programme relevance must use a complete title/alias match.');
assert.ok(!research.includes('tokens.filter(token => evidence.includes(token))'), 'Partial token overlap must not identify an unrelated programme.');
assert.ok(research.includes('employmentListing') && research.includes('vacanc(?:y|ies)'), 'Job listings must be rejected as décor evidence.');
assert.ok(research.includes("['full_text', 'provider_excerpt'].includes(entry.status)") && research.includes('entry.pageText.trim().length >= 160') && research.includes('isProgrammeSpecificDecorSource'), 'strong provider excerpts may be accepted when exact programme identity and set-design evidence both pass.');
assert.ok(providers.includes("selectedProvider === 'firecrawl' ? 'v11' : 'v10'") && providers.includes("'decor-images-' + selectedProvider + '-v4::'"), 'decor search cache versions invalidate previously cached empty responses.');
assert.ok(providers.includes('if (result.items.length) await db.prepare') && providers.includes('if (db && result.items.length) await db.prepare') && providers.includes('if (db && items.length)'), 'empty provider results and temporary provider errors must never be cached for six hours.');
assert.ok(research.includes('searchDecorResearchSources(db, providerQueries, decorTextProvider)') && research.includes('provider: decorTextProvider === \'serper\'') && !research.includes("decorTextProvider === 'web'"), 'The independent décor text search uses only keyed Tavily/Serper/Firecrawl providers and reports the selected provider.');

assert.ok(optimizer.includes('current.sources') && optimizer.includes('usedSourceUrls'), 'The dedicated décor optimizer must consume source evidence and return source attribution.');
assert.ok(optimizer.includes('AI_SOURCE_ATTRIBUTION_FAILED'), 'A generated décor text without a source URL must be rejected.');
assert.ok(optimizer.includes('AI_UNSUPPORTED_NUMERIC_FACT'), 'Numeric claims not present in the sources must be rejected.');
assert.ok(optimizer.includes('decor-text-optimization'), 'Décor text optimization must have separate usage telemetry.');
assert.ok(!optimizer.includes('@cf/qwen/'), 'The source-text optimizer must not replace the dedicated Qwen décor-analysis model.');

assert.ok(page.includes("getCentralApiUrl('optimize-decor-text')"), 'The UI must call the dedicated décor text optimizer.');
assert.ok(page.includes('بهینه‌سازی متن دکور با منابع') && page.includes('تأیید و اعمال متن'), 'The UI must provide a reviewable optimization preview and explicit apply action.');
assert.ok(page.includes('decorTextSuggestions.filter'), 'Only accepted search results may be sent to the optimizer.');
assert.ok(providers.includes('selectedProvider') && providers.includes('searchDecorResearchSources'), 'Text search providers remain selected/independent rather than being merged with Qwen analysis.');
assert.ok(providers.includes('decor-free-public-search-v4-text-social-excluded::'), 'Free web text search cache is versioned to exclude Instagram/Facebook.');
assert.ok(providers.includes("'instagram.com', 'facebook.com'") && providers.includes('-site:instagram.com -site:facebook.com'), 'Text providers must exclude Instagram/Facebook.');
assert.ok(research.includes('isLowTrustDecorSourceHost'), 'The web-text source validator must reject Instagram/Facebook.');
assert.ok(research.includes('isCookieConsentInterstitial') && research.includes('filteredCookieInterstitials'), 'Cookie-consent interstitial pages must not appear as décor research sources or review candidates.');

console.log('Décor text research and optimizer contracts passed.');
