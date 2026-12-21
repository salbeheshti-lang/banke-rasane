#!/usr/bin/env node
/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const route = readFileSync('src/app/api/central/v1/fetch-show-info/route.ts', 'utf8');
const page = readFileSync('src/app/page.tsx', 'utf8');

const textStart = route.indexOf("if (mode === 'decorTextOnly')");
const textEnd = route.indexOf('const decorQueries = [freeWebQuery]', textStart);
assert.ok(textStart >= 0 && textEnd > textStart, 'the dedicated text-only decor search branch exists');
const text = route.slice(textStart, textEnd);

assert.ok(text.includes(`const baseDecorQuery = [quoteSearchPhrase(decorTitle), '"TV show"', 'decor'].join(' ')`),
  'the only text query is the exact full title + TV show + decor phrase');
assert.ok(text.includes('const freeWebQuery = baseDecorQuery') && text.includes('const freeWebQueries = [baseDecorQuery]'),
  'no selected filters, genres, categories, network names, or custom keywords are appended');
assert.ok(text.includes("const requestedDecorTextProvider: string = 'web'") && text.includes("provider: 'google-all-free'"),
  'the free text route is forced to Google All');
assert.ok(text.includes("https://www.google.com/search?q=") && text.includes("encodeURIComponent(baseDecorQuery)") && text.includes("&num=20&filter=0"),
  'Google All receives the exact query and requests a 20-result window');
assert.ok(!text.includes('https://www.bing.com/search') && !text.includes('specialistTextQuery') &&
  !text.includes('searchPublicDecorFallbackSources') && !text.includes('searchSearxngDecorFallbackSources'),
  'free text search does not call Bing, specialist-domain search, or fallback engines');
assert.ok(!text.includes('isProgrammeSpecificDecorSource') && !text.includes('hasExactProgrammeTitle'),
  'Google All results are never discarded because the publisher title or body omits the programme name');
assert.ok(text.includes("const bingQueue: typeof results = [];") && text.includes('while (selectedResults.length < 20 && googleQueue.length)'),
  'the result window is populated only from Google All');
assert.ok(text.includes("diagnostics.googleAllPagesFetched = 1") && text.includes('diagnostics.fullTextPages += 1'),
  'Google All and actual publisher full-text extraction are reported separately');

const imageStart = route.indexOf('async function fetchDecorImage(');
const imageEnd = route.indexOf('async function scrapeGenericPage(', imageStart);
assert.ok(imageStart >= 0 && imageEnd > imageStart, 'the shared image discovery function exists');
const image = route.slice(imageStart, imageEnd);

assert.ok(route.includes("const requestedImageProvider: 'web' | 'serper' | 'tavily' | 'pipeline' = 'web'"), 'manual decor image search is forced to the free web provider');
assert.ok(route.includes("const imageBaseQuery = '\"' + String(decorTitle)") &&
  route.includes('const imageQuery = imageBaseQuery'),
  'the image query contains only the full programme title, TV show, and decor');
assert.ok(route.includes('googleImagesOnly: true') && image.includes('searchContext.googleImagesOnly === true ? [effectiveManualSearchQuery]'),
  'Google Images receives one exact query without social/site/keyword additions');
assert.ok(image.includes('!searchContext.googleImagesOnly && (exactBingManualMode || !skipLegacySearch)'),
  'Bing Images is bypassed for the manual Google-only path');
assert.ok(image.includes('searchContext.googleImagesOnly === true ? Promise.resolve([] as DecorImageCandidate[])'),
  'direct specialist image sources are bypassed');
assert.ok(image.includes('searchContext.googleImagesOnly !== true && (!matchesProgrammeTitle(evidence)'),
  'Google Images results are not rejected for lacking the programme name in image metadata or source-page text');
assert.ok(image.includes('isPrivateOrReservedHost(image.hostname)') && image.includes('normalizeDecorImageUrl') &&
  image.includes('licenseStatus: \'unknown\''),
  'URL safety, duplicate handling, and unknown-license review safeguards remain in place');
assert.ok(route.includes("https://www.google.com/search?tbm=isch&q="),
  'the only image-search endpoint in the manual path is Google Images');

assert.ok(page.includes(`return name ? '"' + name.replace`) &&
  page.includes(`return title ? '"' + title.replace`),
  'both UI previews show the same short exact query');
assert.ok(page.includes('جست‌وجو در Google All') && page.includes('جست‌وجو در Google Images'),
  'the UI exposes Google All text search and Google Images image search');
assert.ok(!page.includes('Bing Images · دو صفحه اول') && !page.includes('پایپ‌لاین API · Tavily سپس Serper'),
  'the decor search UI no longer offers Bing, Tavily, or Serper routes');

process.stdout.write('PASS: decor text and image search use only exact Google All / Google Images queries; no programme-name result filtering.\\n');
