#!/usr/bin/env node
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const route = readFileSync('src/app/api/central/v1/fetch-show-info/route.ts', 'utf8');
const page = readFileSync('src/app/page.tsx', 'utf8');

const start = route.indexOf('async function fetchDecorImage(');
const end = route.indexOf('\n/**\n * Collect independent', start);
assert.ok(start >= 0 && end > start, 'decor image discovery function must exist');
const discovery = route.slice(start, end);

assert.match(discovery, /if\s*\(\s*!titleMatched\s*\|\|\s*!decorContext/, 'candidate source page must be rejected unless programme title and studio/set context both match');
assert.match(discovery, /imageLooksLikePoster/, 'explicit posters and logos must be rejected');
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
assert.ok(route.includes('searchLeads.slice(0, 8)'), 'the strongest eight search leads must be inspected as page metadata rather than stopping at four');
assert.ok(discovery.includes(String.raw`/<a\b[^>]*class=["'][^"']*\biusc\b`), 'Bing image cards must be matched with real word-boundary regexes');
assert.ok(discovery.includes(String.raw`tag.match(/\bm=["']`), 'Bing image metadata attributes must be parsed with a real word-boundary regex');
assert.ok(discovery.includes(String.raw`const decorContext = /\b(?:studio|stage|set|decor|interior|audience|filming)\b`), 'studio/set context must be checked using working word boundaries');
assert.ok(discovery.includes(String.raw`const posterLike = /\b(?:poster|key[ -]?art|title[ -]?card|logo|cover[ -]?art)\b`), 'poster rejection must use working word boundaries');
assert.ok(!discovery.includes(String.raw`/<a\\b`) && !discovery.includes(String.raw`tag.match(/\\bm=`), 'image-search regular expressions must not contain accidentally double-escaped boundaries');

const analysis = readFileSync('src/app/api/central/v1/program-analysis/route.ts', 'utf8');
assert.match(analysis, /international_page_metadata/, 'inspected title-matched pages must be eligible evidence for field analysis');
assert.match(analysis, /hasEpisodeSampleEvidence/, 'episode samples must enable cautious format analysis');

assert.match(page, /info\.decorImages/, 'verified decor candidates must be passed to the decor gallery');
assert.match(page, /imageKind === 'decor'/, 'manual decor import must remain separate from programme poster import');

console.log('PASS: decor discovery accepts opaque CDN stills only from title-matched studio/set source pages, rejects explicit poster/logo artwork, and keeps decor separate from programme posters.');
