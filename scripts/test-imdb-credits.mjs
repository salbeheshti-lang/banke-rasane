import assert from 'node:assert/strict';
import { extractIMDbHostCredits } from '../src/lib/imdb-credits.ts';

const fixture = `
<div data-testid="title-cast-item">
  <a data-testid="title-cast-item__actor" href="/name/nm4079699/">Alex Logan</a>
  <ul data-testid="cast-item-characters-list"><li><span>Self - Host</span></li></ul>
</div>
<div data-testid="title-cast-item">
  <a data-testid="title-cast-item__actor" href="/name/nm9213632/">Bret Federigan</a>
  <ul data-testid="cast-item-characters-list"><li><span>Self - Interviewer</span></li></ul>
</div>
<div data-testid="title-cast-item">
  <a data-testid="title-cast-item__actor" href="/name/nm4184546/">Albert Lawrence</a>
  <ul data-testid="cast-item-characters-list"><li><span>Self - Host</span></li></ul>
</div>
<div data-testid="title-cast-item">
  <a data-testid="title-cast-item__actor" href="/name/nm0000001/">Guest Person</a>
  <ul data-testid="cast-item-characters-list"><li><span>Self</span></li></ul>
</div>`;
assert.deepEqual(extractIMDbHostCredits(fixture), ['Alex Logan', 'Albert Lawrence']);
assert.deepEqual(extractIMDbHostCredits(''), []);
process.stdout.write('PASS: IMDb cast roles select explicit hosts/presenters and exclude interviewers and ordinary cast.\\n');
