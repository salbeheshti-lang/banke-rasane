import assert from 'node:assert/strict';

const originalFetch = globalThis.fetch;
try {
  const { translateWithGoogle } = await import('../src/lib/translation-fallback.ts');
  const requestedSources = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    assert.match(url.hostname, /^translate\\.google(?:apis)?\\.com$/);
    requestedSources.push(url.searchParams.get('sl'));
    return new Response(JSON.stringify([[['این یک ترجمه فارسی است', 'This is a Persian translation']]]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  assert.equal(await translateWithGoogle('This is a Persian translation'), 'این یک ترجمه فارسی است',
    'Google fallback must parse the provider response and return Persian text');
  assert.equal(requestedSources[0], 'en', 'English source must prefer explicit English-to-Persian translation');

  globalThis.fetch = async () => new Response(JSON.stringify([[['English only output', 'test']]]), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(await translateWithGoogle('test'), null,
    'Non-Persian provider output must be rejected so the original text is preserved');

  globalThis.fetch = async () => { throw new Error('simulated provider outage'); };
  assert.equal(await translateWithGoogle('test'), null,
    'Provider outage must be handled without throwing into the form');
  console.log('PASS translation fallback provider: Persian parsing, non-Persian rejection, and provider outage handling.');
} finally {
  globalThis.fetch = originalFetch;
}
