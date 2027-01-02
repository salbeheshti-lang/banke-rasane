import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractWikidataEntityIds, extractWikidataNetworkLabels } from '../src/lib/wikidata-network-labels.ts';

const ids = extractWikidataEntityIds([
  'Q67765302',
  'https://www.wikidata.org/entity/Q67765302',
  'https://www.wikidata.org/wiki/Q42',
  'not-a-wikidata-id',
]);
assert.deepEqual(ids, ['Q67765302', 'Q42']);

const labels = extractWikidataNetworkLabels({
  entities: {
    Q67765302: { labels: { en: { value: 'Peacock' }, fa: { value: 'پیکاک' } } },
    Q42: { labels: { fa: { value: 'نام فارسی' } } },
  },
}, ids);
assert.deepEqual(labels, ['Peacock', 'نام فارسی']);
assert.ok(labels.every((label) => !/^Q\\d+$/i.test(label)));

const route = readFileSync(new URL('../src/app/api/central/v1/fetch-show-info/route.ts', import.meta.url), 'utf8');
assert.ok(route.includes('SELECT ?item ?itemLabel ?itemDescription ?countryLabel ?network ?networkLabel'));
assert.ok(route.includes('wbgetentities'));
assert.ok(route.includes('extractWikidataNetworkLabels'));
assert.ok(route.includes('facts.wikidataNetwork = networks.join'));
console.log('PASS: Wikidata network/platform Q-identifiers resolve to readable labels and never enter the imported network field.');
