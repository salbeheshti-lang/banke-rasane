#!/usr/bin/env node
/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const route = readFileSync('src/app/api/central/v1/fetch-show-info/route.ts', 'utf8');
const legacyRoute = readFileSync('src/app/api/fetch-show-info/route.ts', 'utf8');
const page = readFileSync('src/app/page.tsx', 'utf8');

const start = route.indexOf('async function fetchDecorImage(');
const end = route.indexOf('\n/**\n * Collect independent', start);
assert.ok(start >= 0 && end > start, 'decor image discovery function must exist');
const discovery = route.slice(start, end);
const legacyStart = legacyRoute.indexOf('async function fetchDecorImage(');
const legacyEnd = legacyRoute.indexOf('\n/**\n * Collect independent', legacyStart);
assert.ok(legacyStart >= 0 && legacyEnd > legacyStart, 'legacy decor image discovery function must exist');
assert.equal(legacyRoute.slice(legacyStart, legacyEnd), discovery, 'legacy and central APIs must use identical decor discovery and poster-separation logic');
assert.match(discovery, /lookup\/shows\?imdb=/, 'an exact IMDb ID must unlock episode stills from the matched TVmaze record');
assert.ok(discovery.includes(String.raw`if (/^tt\d+$/.test(exactImdbId))`), 'the exact IMDb ID guard must use a working digit regex, not a double-escaped literal');
assert.match(discovery, /search\/shows\?q=/, 'TVmaze title search is used as a fallback when its IMDb lookup endpoint has no record');
assert.ok(discovery.includes("String(candidate?.externals?.imdb || '').trim().toLowerCase() === exactImdbId"), 'TVmaze title-search fallback must still require the exact IMDb ID, never title-only matching');
assert.match(discovery, /episode\.image\.original \|\| episode\.image\.medium/, 'the decor gallery should use actual episode stills, not the series poster');
assert.match(discovery, /static\.tvmaze\.com/, 'episode still downloads must be restricted to the TVmaze image CDN');
assert.match(route, /fetchDecorImage\(info\.title \|\| nameQuery, String\(info\.imdbUrl/, 'the exact IMDb ID must be passed into decor discovery for name-based imports');
assert.ok(route.includes(String.raw`match(/\btt\d+\b/i)`), 'IMDb URLs must be parsed with working word-boundary expressions');
assert.ok(!discovery.includes(String.fromCharCode(92, 92) + 'd'), 'the TVmaze IMDb guard must not contain a double-escaped digit matcher');

assert.match(discovery, /if\s*\(\s*!titleMatched\s*\|\|\s*!decorContext/, 'candidate source page must be rejected unless programme title and studio/set context both match');
assert.match(discovery, /posterLike/, 'explicit posters and logos must be rejected');
assert.match(discovery, /page\.imageAlt/, 'image alt text should be retained as evidence when available');
assert.doesNotMatch(discovery, /imageTitleMatched/, 'opaque CDN image paths must not be required to contain the programme title');
assert.doesNotMatch(discovery, /imageDecorContext/, 'opaque CDN image paths must not be required to contain studio/decor keywords');
assert.match(discovery, /sourceUrl:\s*pageUrl\.href/, 'every imported image must retain its source page for traceability');
assert.ok(discovery.includes('/images/search'), 'decor discovery must query image search, not only page-share posters');
assert.ok(discovery.includes('metadata.murl'), 'image search must use the actual image URL');
assert.ok(discovery.includes('metadata.purl'), 'image search must retain the publisher/source page URL');
assert.ok(route.includes('official broadcaster channel network country of origin'), 'programme research must target official network and origin evidence');
assert.ok(route.includes('episode format recurring segments programme structure'), 'programme research must target format and episode-structure evidence');
assert.ok(route.includes('studio interior set materials colors audience seating capacity'), 'programme research must target studio and capacity evidence');
assert.ok(route.includes("item.topic === 'decor'") && route.includes("item.topic === 'format'") && route.includes('.slice(0, 12)'), 'format and decor search leads must be prioritized for page inspection instead of only taking the first general results');
assert.match(route, /visibleText = decode\(html/, 'source-page visible body text must be extracted in addition to share metadata');
assert.match(route, /const existingIndex = sources\.findIndex/, 'inspected page evidence must upgrade an earlier search-result snippet for the same URL');
assert.ok(route.includes("topic: candidate.topic || 'general'"), 'inspected page metadata must preserve whether the source came from decor research');
assert.match(route, /strength\(source\) > strength\(existing\)/, 'stronger page evidence must replace weaker search snippets while retaining their context');
assert.match(discovery, /page\.text/, 'decor candidates must be checked against the source page body when image metadata is sparse');
assert.match(discovery, /inspectedImageSourcePages >= 6/, 'source-page verification must be bounded so image search cannot fan out without limit');
assert.match(discovery, /page\.title \|\| ''\).*page\.description/, 'poster detection must inspect publisher page metadata as well as image filename and alt text');
assert.ok(route.includes("topic: programmeFormatSection || programmeFormat ? 'format' : 'general'"), 'Wikipedia format-section evidence must survive source prioritization');
assert.ok(discovery.includes(String.raw`/<a\b[^>]*class=["'][^"']*\biusc\b`), 'Bing image cards must be matched with real word-boundary regexes');
assert.ok(discovery.includes(String.raw`tag.match(/\bm=["']`), 'Bing image metadata attributes must be parsed with a real word-boundary regex');
assert.ok(discovery.includes(String.raw`let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming)\b`), 'studio/set context must be checked using working word boundaries');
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

const analysis = readFileSync('src/app/api/central/v1/program-analysis/route.ts', 'utf8');
assert.match(analysis, /international_page_metadata/, 'inspected title-matched pages must be eligible evidence for field analysis');
assert.match(analysis, /hasEpisodeSampleEvidence/, 'episode samples must enable cautious format analysis');
assert.match(analysis, /source\.topic === 'decor'/, 'analysis must prioritize independently researched decor sources');
assert.match(analysis, /source\.topic === 'format'/, 'analysis must prioritize independently researched format sources');
assert.match(analysis, /source\.topic === 'format' \|\| \['catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'/, 'inspected format pages must survive structural-claim evidence validation');

assert.match(page, /info\.decorImages/, 'verified decor candidates must be passed to the decor gallery');
assert.match(page, /isDecor: true/, 'initial metadata import must request independent decor discovery without relying on stale form type');
assert.match(page, /!info\.titleMismatch && canAnalyzeDecor\(updated\)/, 'decor candidates are imported only after fetched identity and programme type are checked');
assert.match(page, /const isDecorArtwork = !info\.titleMismatch/, 'mismatched programme links cannot add an unrelated decor image');
assert.match(page, /عکس دکور قابل‌استناد پیدا نشد/, 'a missing decor image is reported honestly instead of showing generic import success');
assert.match(page, /decorSearchRequested === true/, 'analysis must refetch stale source context when decor discovery has not run');
assert.match(page, /international_decor_image_candidate: 0/, 'assistant source context must retain decor image evidence before lower-priority snippets');
assert.match(page, /sources\.sort\(\(a: any, b: any\) => sourceRank\(a\) - sourceRank\(b\)\)/, 'topic-based source priority must remain in force after structured evidence is appended');
assert.match(page, /imageKind === 'decor'/, 'manual decor import must remain separate from programme poster import');

console.log('PASS: decor discovery uses exact IMDb-matched episode stills plus verified image-index candidates, rejects explicit poster/logo artwork, and keeps decor separate from programme posters.');
), 'the TVmaze IMDb guard must not contain a double-escaped digit matcher');

assert.match(discovery, /if\s*\(\s*!titleMatched\s*\|\|\s*!decorContext/, 'candidate source page must be rejected unless programme title and studio/set context both match');
assert.match(discovery, /posterLike/, 'explicit posters and logos must be rejected');
assert.match(discovery, /page\.imageAlt/, 'image alt text should be retained as evidence when available');
assert.doesNotMatch(discovery, /imageTitleMatched/, 'opaque CDN image paths must not be required to contain the programme title');
assert.doesNotMatch(discovery, /imageDecorContext/, 'opaque CDN image paths must not be required to contain studio/decor keywords');
assert.match(discovery, /sourceUrl:\s*pageUrl\.href/, 'every imported image must retain its source page for traceability');
assert.ok(discovery.includes('/images/search'), 'decor discovery must query image search, not only page-share posters');
assert.ok(discovery.includes('metadata.murl'), 'image search must use the actual image URL');
assert.ok(discovery.includes('metadata.purl'), 'image search must retain the publisher/source page URL');
assert.ok(route.includes('official broadcaster channel network country of origin'), 'programme research must target official network and origin evidence');
assert.ok(route.includes('episode format recurring segments programme structure'), 'programme research must target format and episode-structure evidence');
assert.ok(route.includes('studio interior set materials colors audience seating capacity'), 'programme research must target studio and capacity evidence');
assert.ok(route.includes("item.topic === 'decor'") && route.includes("item.topic === 'format'") && route.includes('.slice(0, 12)'), 'format and decor search leads must be prioritized for page inspection instead of only taking the first general results');
assert.match(route, /visibleText = decode\(html/, 'source-page visible body text must be extracted in addition to share metadata');
assert.match(route, /const existingIndex = sources\.findIndex/, 'inspected page evidence must upgrade an earlier search-result snippet for the same URL');
assert.ok(route.includes("topic: candidate.topic || 'general'"), 'inspected page metadata must preserve whether the source came from decor research');
assert.match(route, /strength\(source\) > strength\(existing\)/, 'stronger page evidence must replace weaker search snippets while retaining their context');
assert.match(discovery, /page\.text/, 'decor candidates must be checked against the source page body when image metadata is sparse');
assert.match(discovery, /inspectedImageSourcePages >= 6/, 'source-page verification must be bounded so image search cannot fan out without limit');
assert.match(discovery, /page\.title \|\| ''\).*page\.description/, 'poster detection must inspect publisher page metadata as well as image filename and alt text');
assert.ok(route.includes("topic: programmeFormatSection || programmeFormat ? 'format' : 'general'"), 'Wikipedia format-section evidence must survive source prioritization');
assert.ok(discovery.includes(String.raw`/<a\b[^>]*class=["'][^"']*\biusc\b`), 'Bing image cards must be matched with real word-boundary regexes');
assert.ok(discovery.includes(String.raw`tag.match(/\bm=["']`), 'Bing image metadata attributes must be parsed with a real word-boundary regex');
assert.ok(discovery.includes(String.raw`let decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming)\b`), 'studio/set context must be checked using working word boundaries');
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

const analysis = readFileSync('src/app/api/central/v1/program-analysis/route.ts', 'utf8');
assert.match(analysis, /international_page_metadata/, 'inspected title-matched pages must be eligible evidence for field analysis');
assert.match(analysis, /hasEpisodeSampleEvidence/, 'episode samples must enable cautious format analysis');
assert.match(analysis, /source\.topic === 'decor'/, 'analysis must prioritize independently researched decor sources');
assert.match(analysis, /source\.topic === 'format'/, 'analysis must prioritize independently researched format sources');
assert.match(analysis, /source\.topic === 'format' \|\| \['catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'/, 'inspected format pages must survive structural-claim evidence validation');

assert.match(page, /info\.decorImages/, 'verified decor candidates must be passed to the decor gallery');
assert.match(page, /isDecor: true/, 'initial metadata import must request independent decor discovery without relying on stale form type');
assert.match(page, /!info\.titleMismatch && canAnalyzeDecor\(updated\)/, 'decor candidates are imported only after fetched identity and programme type are checked');
assert.match(page, /const isDecorArtwork = !info\.titleMismatch/, 'mismatched programme links cannot add an unrelated decor image');
assert.match(page, /عکس دکور قابل‌استناد پیدا نشد/, 'a missing decor image is reported honestly instead of showing generic import success');
assert.match(page, /decorSearchRequested === true/, 'analysis must refetch stale source context when decor discovery has not run');
assert.match(page, /international_decor_image_candidate: 0/, 'assistant source context must retain decor image evidence before lower-priority snippets');
assert.match(page, /sources\.sort\(\(a: any, b: any\) => sourceRank\(a\) - sourceRank\(b\)\)/, 'topic-based source priority must remain in force after structured evidence is appended');
assert.match(page, /imageKind === 'decor'/, 'manual decor import must remain separate from programme poster import');

console.log('PASS: decor discovery uses exact IMDb-matched episode stills plus verified image-index candidates, rejects explicit poster/logo artwork, and keeps decor separate from programme posters.');
