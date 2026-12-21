#!/usr/bin/env node
/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const route = readFileSync('src/app/api/central/v1/fetch-show-info/route.ts', 'utf8');
const page = readFileSync('src/app/page.tsx', 'utf8');
const providers = readFileSync('src/lib/research-provider-orchestrator.ts', 'utf8');

const textStart = route.indexOf("if (mode === 'decorTextOnly')");
const textEnd = route.indexOf("if (mode === 'decorOnly' || mode === 'decorResearch')", textStart);
assert.ok(textStart >= 0 && textEnd > textStart, 'dedicated text-only decor route exists');
const text = route.slice(textStart, textEnd);
assert.ok(text.includes("const baseDecorQuery = [quoteSearchPhrase(decorTitle), '\"TV show\"', 'decor'].join(' ')"),
  'Google All query is the exact quoted title + TV show + decor');
assert.ok(text.includes("const requestedTextProvider = requestBody?.decorTextProvider === 'serper' || requestBody?.decorTextProvider === 'tavily'"),
  'text route accepts independent Google, Tavily and Serper selections');
assert.ok(text.includes("searchDecorResearchSources(db, [apiDecorQuery], decorTextProvider)"),
  'selected API text provider is called directly without chaining another provider');
assert.ok(text.includes("provider: 'google-all-free'") && text.includes('encodeURIComponent(baseDecorQuery)'),
  'free web text path is Google All only and uses the exact base query');
assert.ok(text.includes('const freeWebQueries = [baseDecorQuery]'),
  'Google All receives no category, genre, keyword or custom suffix');
assert.ok(!text.includes('hasExactProgrammeTitle') && !text.includes('isProgrammeSpecificDecorSource'),
  'manual text results are not filtered because the programme title is absent from a result page');
assert.ok(text.includes('scrapeGenericPage(parsed, 12000, 0)') && text.includes('translationStatus: isPersian'),
  'Tavily and Serper results are opened, extracted, translated when possible and retained in original form otherwise');

const imageStart = route.indexOf("const requestedImageProvider = requestBody?.decorImageProvider");
const imageEnd = route.indexOf("if (decor) {", imageStart);
assert.ok(imageStart >= 0 && imageEnd > imageStart, 'image route has provider-specific selection');
const image = route.slice(imageStart, imageEnd);
assert.ok(image.includes("requestedImageProvider === 'web'") && image.includes('googleImagesOnly: true'),
  'free image path uses Google Images only');
assert.ok(image.includes('searchDecorImagesWithTavily(db, apiImageQuery, requestedImageProvider)'),
  'Tavily Images and Serper Images are invoked directly as separate providers');
assert.ok(!image.includes('runImageProvider') && !image.includes('fallbackUsed: true'),
  'image provider paths do not auto-fallback into each other');
assert.ok(providers.includes("readKey(env, ['TAVILY_DECOR_API_KEY'])") &&
  providers.includes("readKey(env, ['SERPER_API_KEY'])") &&
  providers.includes("readKey(env, ['TAVILY_DECOR_IMAGE_API_KEY', 'TAVILY_API_KEY'])"),
  'Tavily text, Serper, and Tavily image credentials remain separately scoped');

assert.ok(page.includes("type DecorSearchProvider = 'web' | 'tavily' | 'serper'") &&
  page.includes("type DecorImageProvider = 'web' | 'tavily' | 'serper'"),
  'UI exposes three separate providers for both text and image search');
assert.ok(page.includes("handleDecorTextSearch(decorTextActiveProvider)") &&
  page.includes("searchDecorImages(decorImageActiveProvider)"),
  'the selected provider is sent to the matching independent API route');
assert.ok(page.includes('Google All · رایگان') && page.includes('Tavily · API مستقل') && page.includes('Serper · API مستقل') &&
  page.includes('Tavily Images · API مستقل') && page.includes('Serper Images · API مستقل'),
  'UI exposes Google, Tavily and Serper as separate choices');

process.stdout.write('PASS: Google All/Images remain isolated free paths; Tavily and Serper text/image paths are restored independently.\n');
