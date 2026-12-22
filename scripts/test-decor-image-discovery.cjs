#!/usr/bin/env node
/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const route = readFileSync('src/app/api/central/v1/fetch-show-info/route.ts', 'utf8');
const page = readFileSync('src/app/page.tsx', 'utf8');
const providers = readFileSync('src/lib/research-provider-orchestrator.ts', 'utf8');
const workflow = readFileSync('.github/workflows/deploy-central-qa.yml', 'utf8');
const envExample = readFileSync('.env.example', 'utf8');

assert.ok(route.includes('function searchFreeWebEngine'), 'direct free-web search connector exists');
assert.ok(route.includes('https://www.google.com/search?q='), 'Google web results are fetched directly');
assert.ok(route.includes('https://www.bing.com/search?q='), 'Bing web results are fetched directly');
assert.ok(route.includes("requestedEngine === 'both'"), 'Google and Bing can be queried together');
assert.ok(route.includes('GOOGLE_CHALLENGE_OR_CONSENT') || route.includes('_CHALLENGE_OR_CONSENT'), 'blocked search pages are diagnosed instead of silently substituted');
assert.ok(route.includes("decorTextProvider: 'web'") || route.includes("decorTextProvider: 'firecrawl'") || route.includes("decorTextProvider === 'web'"), 'free-web text route remains distinct from API providers');

assert.ok(route.includes("requestBody?.decorTextProvider || ''") && route.includes("'firecrawl'"), 'text route accepts Firecrawl as an independent provider');
assert.ok(route.includes('searchDecorResearchSources(db, providerQueries, decorTextProvider)'), 'Tavily, Serper and Firecrawl text routes call only the selected provider with multiple full-title queries');
assert.ok(providers.includes('.slice(0, 3)') && providers.includes('callFirecrawlDecorText(query, apiKey)'), 'API providers execute up to three targeted queries instead of silently truncating to one');
assert.ok(page.includes("const decorResearchProviders: Array<'tavily' | 'serper' | 'firecrawl' | 'web'> = ['tavily', 'serper', 'firecrawl', 'web']") && page.includes("mode: 'decorTextOnly'"), 'automatic metadata import starts independent decor text research and advances to the next provider when no relevant source is found');
assert.ok(route.includes('firecrawlContent.length >= 240'), 'Firecrawl markdown is reused as extracted page content');
assert.ok(route.includes("decorTextProvider === 'firecrawl' ? 12 : 8"), 'Firecrawl inspects all returned markdown results while other providers retain the bounded publisher-fetch limit');
assert.ok(route.includes("status === 'not_inspected'"), 'Firecrawl results without embedded markdown remain explicitly marked when publisher fetches are capped');
assert.ok(route.includes("entry.status !== 'not_inspected' && entry.url && isProgrammeSpecificDecorSource"), 'uninspected pages cannot be promoted into accepted evidence sources');
assert.ok(route.includes("notInspectedCandidates: inspected.filter(entry => entry.status === 'not_inspected').length"), 'diagnostics count uninspected Firecrawl pages separately');
assert.ok(route.includes('isProgrammeSpecificDecorSource') && route.includes('rejectedIrrelevantCandidates'), 'Firecrawl/Tavily/Serper candidates are checked against programme identity and set-design evidence');
assert.ok(providers.includes('excludeDomains') && providers.includes("'etsy.com'"), 'Firecrawl excludes unrelated retail marketplace results');

assert.ok(route.includes("requestBody?.decorImageProvider || ''") && route.includes("'firecrawl'"), 'image route accepts Firecrawl independently');
assert.ok(route.includes("searchDecorImagesWithTavily(db, apiImageQuery, requestedImageProvider)"), 'API image providers are called through the selected independent route');
assert.ok(route.includes('googleImagesOnly: engine === \'google\''), 'Google Images can be selected independently');
assert.ok(route.includes('exactBingImagesOnly: engine === \'bing\''), 'Bing Images can be selected independently');
assert.ok(route.includes('searchContext.exactBingImagesOnly !== true'), 'Bing-only image search does not also run Google');
assert.ok(!route.includes('searchContext.googleImagesOnly !== true && (!matchesProgrammeTitle(evidence)'), 'Google Images no longer bypasses programme/decor relevance checks');

assert.ok(providers.includes("readKey(env, ['TAVILY_DECOR_API_KEY'])"), 'Tavily text key remains independent');
assert.ok(providers.includes("readKey(env, ['SERPER_API_KEY'])"), 'Serper key remains independent');
assert.ok(providers.includes("readKey(env, ['TAVILY_DECOR_IMAGE_API_KEY', 'TAVILY_API_KEY'])"), 'Tavily image key remains independent');
assert.ok(providers.includes("readKey(env, ['FIRECRAWL_API_KEY'])"), 'Firecrawl accepts its own optional API key');
assert.ok(providers.includes("if (apiKey) headers.Authorization = 'Bearer ' + apiKey"), 'Firecrawl supports keyless Search without sending an empty Authorization header');
assert.ok(providers.includes("firecrawl_decor_images: 30") && providers.includes("firecrawl_decor: 30"), 'Firecrawl text and image calls have independent local quota buckets');
assert.ok(envExample.includes('FIRECRAWL_API_KEY=') && !/FIRECRAWL_API_KEY=[^"\\s]/.test(envExample), 'Firecrawl key is documented as an empty optional server-side variable');
assert.ok(workflow.includes('feat/firecrawl-independent-decor-research-2026-12-22') && workflow.includes("if: github.ref == 'refs/heads/feat/firecrawl-independent-decor-research-2026-12-22'"), 'only the isolated Firecrawl feature branch is enabled for QA Worker deployment');
assert.ok(providers.includes('https://api.firecrawl.dev/v2/search'), 'Firecrawl uses its official v2 search endpoint');
assert.ok(providers.includes("sources: ['web']") && providers.includes("sources: ['images']"), 'Firecrawl text and image search use separate source types');
assert.ok(providers.includes("selectedProvider: 'serper' | 'tavily' | 'firecrawl'"), 'Firecrawl image search is an independent provider choice');

assert.ok(page.includes("type DecorSearchProvider = 'web' | 'tavily' | 'serper' | 'firecrawl'"), 'text UI exposes Firecrawl without removing existing providers');
assert.ok(page.includes("type DecorImageProvider = 'web' | 'tavily' | 'serper' | 'firecrawl'"), 'image UI exposes Firecrawl without removing existing providers');
assert.ok(page.includes("useState<'google' | 'bing' | 'both'>('both')"), 'Google/Bing/both selection is available in the UI');
assert.ok(page.includes('Google / Bing · رایگان') && page.includes('Firecrawl · مستقل'), 'free web and Firecrawl controls are visible');
assert.ok(page.includes('Tavily · API مستقل') && page.includes('Serper · API مستقل'), 'Tavily and Serper controls remain visible');
assert.ok(page.includes('decorWebEngine: provider === \'web\' ? decorTextWebEngine : undefined'), 'text engine choice is sent to the backend');
assert.ok(page.includes('decorWebEngine: provider === \'web\' ? decorImageWebEngine : undefined'), 'image engine choice is sent to the backend');

process.stdout.write('PASS: internal Google/Bing web search, Firecrawl text/images, and isolated Tavily/Serper routes are wired.\\n');
