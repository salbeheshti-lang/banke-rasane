import assert from 'node:assert/strict';
import { inferProgramStructure } from '../src/lib/program-structure.ts';
import { readFileSync } from 'node:fs';

const cases = [
  [{ imdbContentType: 'TVSeries', imdbGenres: 'Talk-Show, Comedy, News' }, 'تاک‌شو', false],
  [{ imdbContentType: 'series', imdbGenres: 'Talk-Show' }, 'تاک‌شو', false],
  [{ imdbContentType: 'series', imdbGenres: 'Reality, Game Show' }, 'مسابقه / رئالیتی‌شو', false],
  [{ imdbContentType: 'TVMiniSeries', imdbGenres: 'Drama' }, 'مینی‌سریال', false],
  [{ imdbContentType: 'Movie', imdbGenres: 'Drama' }, 'فیلم سینمایی', true],
  [{ imdbContentType: 'Movie', imdbGenres: 'Documentary' }, 'فیلم مستند', true],
  [{ imdbContentType: 'movie', imdbGenres: 'Documentary' }, 'فیلم مستند', true],
  [{ imdbContentType: 'episode' }, 'قسمت تلویزیونی', false],
  [{ imdbContentType: 'TVSeries', imdbGenres: 'Documentary' }, 'مستند سریالی', false],
  [{ tvmazeType: 'Reality', tvmazeGenres: 'Game Show' }, 'مسابقه / رئالیتی‌شو', false],
  [{ imdbContentType: 'TVSeries', imdbGenres: 'Animation' }, 'سریال انیمیشنی', false],
  [{ tvmazeType: 'Talk Show' }, 'تاک‌شو', false],
  [{ wikipediaFormat: 'Interview' }, 'تاک‌شو', false],
  [{ wikipediaFormat: 'News magazine' }, 'برنامه خبری', false],
  [{ wikipediaFormat: 'Quiz show' }, 'مسابقه / رئالیتی‌شو', false],
  [{ wikipediaFormat: 'Morning show' }, 'برنامه صبحگاهی', false],
  [{ wikipediaFormat: 'Variety show' }, 'برنامه ترکیبی', false],
  [{ wikidataDescription: 'American talk show that aired on CBS' }, 'تاک‌شو', false],
  [{ imdbDescription: "A weekday gabfest offering a female perspective on the day's headlines." }, 'تاک‌شو', false],
  [{ wikidataDescription: 'American reality television series' }, 'مسابقه / رئالیتی‌شو', false],
  [{ researchEvidence: 'A high-stakes cooking competition and survival show featuring 100 chefs.' }, 'مسابقه / رئالیتی‌شو', false],
  [{ researchEvidence: 'A cooking contest with elimination rounds and competing chefs.' }, 'مسابقه / رئالیتی‌شو', false],
  [{ researchEvidence: 'A cooking competition with elimination challenges and professional chefs.' }, 'مسابقه / رئالیتی‌شو', false],
  [{ researchEvidence: 'An unscripted food competition series.' }, 'مسابقه / رئالیتی‌شو', false],
  [{ researchEvidence: 'A weekly video podcast with interviews.' }, 'ویدئوپادکست', false],
  [{ wikipediaFormat: 'Political debate programme' }, 'مناظره', false],
  [{ researchEvidence: 'An investigative news report about public policy.' }, 'گزارش', false],
  [{ imdbContentType: 'series', imdbGenres: 'Documentary, Reality-TV' }, 'مستند سریالی', false],
  [{ imdbContentType: 'series', imdbGenres: 'Game Show, Reality TV' }, 'مسابقه / رئالیتی‌شو', false],
  [{ wikipediaFormat: 'Interview programme' }, 'تاک‌شو', false],
  [{ imdbContentType: 'series', imdbGenres: 'Talk Show, Comedy' }, 'تاک‌شو', false],
  [{ imdbContentType: 'series', imdbGenres: 'Reality-TV, Game Show' }, 'مسابقه / رئالیتی‌شو', false],
  [{ imdbContentType: 'TVSeries', imdbGenres: 'Drama' }, 'سریال تلویزیونی', false],
];

for (const [evidence, expected, isFilm] of cases) {
  const actual = inferProgramStructure(evidence);
  assert.ok(actual, 'supported source evidence should produce a structure');
  assert.equal(actual.label, expected);
  assert.equal(actual.isFilm, isFilm);
  assert.equal(actual.isFilm, expected === 'فیلم سینمایی' || expected === 'فیلم مستند');
}
assert.equal(inferProgramStructure({ wikipediaType: 'Comedy, satire, political' }), null,
  'ordinary subject genres must not be mistaken for a programme structure');
assert.equal(inferProgramStructure({}), null, 'no evidence must remain unclassified');

import { inferArchiveCategory } from '../src/lib/program-structure.ts';
assert.equal(inferArchiveCategory(['Comedy'], '', [
  { id: 'comedy', nameFa: 'تاک‌شوی طنز و کمدی', name: 'Comedy', aliases: ['طنز'] },
  { id: 'news', nameFa: 'تاک‌شوی سیاسی و خبری', name: 'News/Politics', aliases: ['خبری', 'سیاسی'] },
]), 'تاک‌شوی طنز و کمدی', 'a unique explicit genre must map to the configured archive category');
assert.equal(inferArchiveCategory(['Comedy', 'News'], '', [
  { id: 'comedy', nameFa: 'تاک‌شوی طنز و کمدی', name: 'Comedy' },
  { id: 'news', nameFa: 'تاک‌شوی سیاسی و خبری', name: 'News' },
]), null, 'ambiguous genre evidence must not arbitrarily choose a category');

const gameShowCandidates = [
  { id: 'reality-show', nameFa: 'رئالیتی‌شو', name: 'Reality TV', aliases: ['Reality-TV', 'Reality Television'] },
  { id: 'competition', nameFa: 'مسابقه', name: 'Competition / Game Show', aliases: ['Competition', 'Game Show', 'Game-Show', 'Contest'] },
];
assert.equal(
  inferArchiveCategory(['Game-Show', 'Reality-TV'], '', gameShowCandidates),
  'مسابقه',
  'Game-Show must take precedence over the broader Reality-TV tag for archive category inference',
);
assert.equal(
  inferArchiveCategory(['Reality-TV'], '', gameShowCandidates),
  'رئالیتی‌شو',
  'Reality-TV without a game-show signal must map to the reality-show category',
);

assert.equal(inferArchiveCategory([], 'A programme with a modern studio set.', [
  { id: 'comedy', nameFa: 'تاک‌شوی طنز و کمدی', name: 'Comedy' },
]), null, 'decor/style language must not infer an archive category');

const centralFetch = readFileSync(new URL('../src/app/api/central/v1/fetch-show-info/route.ts', import.meta.url), 'utf8');
const legacyFetch = readFileSync(new URL('../src/app/api/fetch-show-info/route.ts', import.meta.url), 'utf8');
const page = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
for (const source of [centralFetch, legacyFetch]) {
  assert.ok(source.includes('applyProgramStructure(info)'), 'metadata import must classify from source evidence');
  assert.ok(source.includes("'omdb_title_metadata'"), 'OMDb structured metadata must be included in the evidence whitelist for programme structure');

  assert.ok(source.includes('wikidataDescription: evidence.wikidataDescription'), 'exact-title Wikidata description must contribute to structure classification when IMDb blocks genre metadata');
  assert.ok(source.includes('info.imdbContentType = String(record.Type)'), 'name-only OMDb import must pass the IMDb content type into the structure classifier');
  assert.ok(source.includes('info.imdbGenres = String(omdbRecord.Genre)') && source.includes('info.imdbContentType = String(omdbRecord.Type)'), 'exact IMDb ID fallback preserves OMDb genre/type evidence even when display genres were already populated');
  assert.ok(source.includes('info.genres = String(record.Genre)'), 'name-only OMDb import must pass IMDb genres into the structure classifier');
  assert.ok(!source.includes('info._formatSectionText'), 'Wikipedia format prose must not be copied into the structure field or description');
  if (source === legacyFetch) assert.ok(!source.includes('delete info.format'), 'inconclusive classification must not erase a provider-supplied format');

}
assert.ok(centralFetch.includes('[fetch-show-info] upstream_unavailable'), 'failed upstream requests must be recorded with a safe host/error classification');
assert.match(centralFetch, /upstream_unavailable[\s\S]{0,180}return null;/, 'an unavailable optional provider must not throw and abort the whole import');
assert.ok(centralFetch.includes('optional_reference_research_failed'), 'secondary reference research must fail independently from core metadata');
assert.ok(centralFetch.includes('optional_decor_search_failed'), 'decor image discovery must not block core programme metadata');
assert.ok(centralFetch.includes('FETCH_INFO_INTERNAL_ERROR') && centralFetch.includes('requestId') && centralFetch.includes('failureStage'), 'unexpected server errors must return a correlation ID and log the failing stage without exposing internals');
const categoryAutoMapping = /info\.category\s*=/;
assert.ok(!categoryAutoMapping.test(centralFetch), 'the server resolver must not invent the dynamic archive category catalogue');
assert.ok(page.includes('inferArchiveCategory(categoryTopics, categoryEvidence, genres || [])'), 'the form must map explicit imported topics into the configured archive category catalogue');
assert.ok(page.includes('inferProgramStructure({'), 'the form must retry structure inference from imported source evidence when the API response omits it');
const posterGallery = page.slice(page.indexOf('title="تصاویر معرفی و پوستر برنامه"'), page.indexOf('/* Tags editor'));
assert.ok(posterGallery.includes("format: prev.format || info.format || ''"), 'IMDb programme structure must also merge when a link is imported from the programme poster gallery');
assert.ok(page.includes('تشخیص از لینک: فیلم، سریال، مستند، تاک‌شو، مسابقه و...'), 'the form must describe broad content structure');
assert.ok(page.includes('updated.format = normalizePersianDisplay(String(info.format || inferredStructure?.label))'), 'IMDb/Wikipedia metadata import must transfer the inferred primary structure into the form');
assert.ok(!page.includes("'category', 'country', 'operationalCapacity', 'format'"), 'archive category and detected structure must not be translated');
console.log('PASS programme structure inference: IMDb, TVmaze, Wikipedia evidence; category taxonomy remains separate.');
