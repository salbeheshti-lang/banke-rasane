import assert from 'node:assert/strict';
import { inferProgramStructure } from '../src/lib/program-structure.ts';

const cases = [
  [{ imdbContentType: 'TVSeries', imdbGenres: 'Talk-Show, Comedy, News' }, 'تاک‌شو', false],
  [{ imdbContentType: 'TVMiniSeries', imdbGenres: 'Drama' }, 'مینی‌سریال', false],
  [{ imdbContentType: 'Movie', imdbGenres: 'Drama' }, 'فیلم سینمایی', true],
  [{ imdbContentType: 'Movie', imdbGenres: 'Documentary' }, 'فیلم مستند', true],
  [{ imdbContentType: 'TVSeries', imdbGenres: 'Documentary' }, 'مستند سریالی', false],
  [{ tvmazeType: 'Reality', tvmazeGenres: 'Game Show' }, 'مسابقه / رئالیتی‌شو', false],
  [{ imdbContentType: 'TVSeries', imdbGenres: 'Animation' }, 'سریال انیمیشنی', false],
  [{ tvmazeType: 'Talk Show' }, 'تاک‌شو', false],
  [{ imdbContentType: 'TVSeries', imdbGenres: 'Drama' }, 'سریال تلویزیونی', false],
];

for (const [evidence, expected, isFilm] of cases) {
  const actual = inferProgramStructure(evidence);
  assert.ok(actual, 'supported source evidence should produce a structure');
  assert.equal(actual.label, expected);
  assert.equal(actual.isFilm, isFilm);
}
assert.equal(inferProgramStructure({ wikipediaType: 'Comedy, satire, political' }), null,
  'ordinary subject genres must not be mistaken for a programme structure');
assert.equal(inferProgramStructure({}), null, 'no evidence must remain unclassified');
console.log('PASS programme structure inference: IMDb, TVmaze, documentary, talk-show, film and series evidence.');
