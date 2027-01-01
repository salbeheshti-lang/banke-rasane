import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(path, 'utf8');
const sourcePreview = read('src/app/api/central/v1/decor-source-preview/route.ts');
const imagePreview = read('src/app/api/central/v1/decor-image-preview/route.ts');
const specialist = read('src/app/api/central/v1/decor-specialist-research/route.ts');
const fetchShowInfo = read('src/app/api/central/v1/fetch-show-info/route.ts');
const page = read('src/app/page.tsx');

assert.doesNotMatch(sourcePreview, /FIRECRAWL_API_KEY|api\.firecrawl\.dev|FIRECRAWL_HTTP_/i,
  'opening a search candidate must fetch the publisher directly, never consume Firecrawl credits');
assert.match(sourcePreview, /fetchPublisherPage\(url\.href/,
  'source preview must use the allowlisted direct publisher fetch with the QA Browser Run path');
assert.match(sourcePreview, /PUBLISHER_HTTP_/,
  'blocked publishers must be reported as publisher access limitations');

assert.match(imagePreview, /MAX_IMAGE_BYTES/,
  'image preview proxy must enforce a response-size limit');
assert.match(imagePreview, /ALLOWED_IMAGE_TYPES/,
  'image preview proxy must reject non-image content');
assert.match(page, /getCentralApiUrl\('decor-image-preview'\)/,
  'décor candidate previews must use the authenticated same-origin image proxy');
assert.match(page, /<DecorCandidatePreviewImage url=\{candidate\.url\}/,
  'review cards must render through the preview component');

assert.match(fetchShowInfo, /Promise\.all\(\[selectedProvider\]/,
  'web décor analysis must execute only the explicitly selected provider');
assert.doesNotMatch(fetchShowInfo, /Promise\.all\(\(\['tavily', 'serper', 'firecrawl'\]/,
  'web décor analysis must not fan out to every paid provider');
assert.match(page, /mode: 'decorResearch',[\s\r\n]+decorTextProvider,/,
  'the UI must pass the selected provider to web décor analysis');

assert.doesNotMatch(page, /const providers = \['tavily', 'serper', 'firecrawl'\]/,
  'no dormant automatic research handler may fan out to every paid provider');

assert.match(specialist, /Promise\.allSettled\(\(\['tavily', 'serper', 'firecrawl'\] as const\)/,
  'the automatic specialist search must execute Tavily, Serper and Firecrawl as independent provider jobs');
assert.match(specialist, /searchDecorResearchSources\(db, providerQueries, provider\)/,
  'each provider job must call the shared Main provider orchestrator with its own provider selector and key');
assert.match(specialist, /searchNewscastStudioDecorText\(titleVariants\)/,
  'the key-free NewscastStudio direct publisher lane must run independently beside the three paid providers');
assert.doesNotMatch(specialist, /FIRECRAWL_API_KEY|TAVILY_API_KEY|SERPER_API_KEY/,
  'provider credentials remain encapsulated in the shared Main orchestrator and are never read in route code');

console.log('Décor provider isolation and image preview contracts passed.');
