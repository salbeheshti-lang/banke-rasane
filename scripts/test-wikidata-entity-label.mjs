import assert from 'node:assert/strict';
import { resolveWikidataEntityLabel } from '../src/lib/wikidata-entity-label.ts';

const fetcher: typeof fetch = async (input) => {
  assert.equal(String(input), 'https://www.wikidata.org/wiki/Special:EntityData/Q67765302.json');
  return new Response(JSON.stringify({
    entities: {
      Q67765302: {
        labels: {
          mul: { language: 'mul', value: 'Peacock' },
          fa: { language: 'fa', value: 'پیکاک' },
        },
      },
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
assert.equal(await resolveWikidataEntityLabel('Q67765302', fetcher), 'پیکاک');
assert.equal(await resolveWikidataEntityLabel('https://www.wikidata.org/entity/Q67765302', fetcher), 'پیکاک');
assert.equal(await resolveWikidataEntityLabel('NBC', fetcher), 'NBC');
assert.equal(await resolveWikidataEntityLabel('Q999999999', async () => new Response('{}', { status: 404 })), '');
process.stdout.write('PASS: raw Wikidata Q identifiers resolve to human-readable network/platform labels.\\n');
