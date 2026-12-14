import assert from 'node:assert/strict';

const originalFetch = globalThis.fetch;
try {
  const { translateWithGoogle } = await import('../src/lib/translation-fallback.ts');
  const requestedSources = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    assert.match(url.hostname, /^translate\.google(?:apis)?\.com$/);
    requestedSources.push(url.searchParams.get('sl'));
    return new Response(JSON.stringify([[['این یک ترجمه فارسی است', 'This is a Persian translation']]]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  assert.equal(await translateWithGoogle('This is a Persian translation'), 'این یک ترجمه فارسی است',
    'Google fallback must parse the provider response and return Persian text');
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const echoed = url.searchParams.get('q') || '';
    return new Response(JSON.stringify([[[echoed, 'source']]]), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const idiom = await translateWithGoogle("A weekday gabfest offering a female perspective on the day's headlines.");
  assert.equal(idiom, 'یک برنامهٔ گفت‌وگومحور در روزهای کاری هفته که تیترهای روز را از نگاه زنان بررسی می‌کند',
    'TV archive glossary must preserve natural Persian equivalents for gabfest and the full idiom');
  assert.equal(requestedSources[0], 'en', 'English source must prefer explicit English-to-Persian translation');

  // Long multi-paragraph descriptions must be split into bounded requests,
  // translated in source order, and reassembled without dropping paragraphs.
  const longSource = 'A'.repeat(900) + '\n\n' + 'B'.repeat(900);
  let longCalls = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    assert.ok(url.searchParams.get('q').length <= 850, 'Google requests must stay within the safe chunk size');
    longCalls += 1;
    return new Response(JSON.stringify([[['ترجمه فارسی کامل ترجمه فارسی کامل ترجمه فارسی کامل ترجمه فارسی کامل ترجمه فارسی کامل', 'chunk']]]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const longTranslation = await translateWithGoogle(longSource);
  assert.equal(longCalls, 4, 'both long source paragraphs must be fully translated in bounded chunks');
  assert.equal(longTranslation.split('\n\n').length, 2, 'source paragraph boundaries must be preserved');
  assert.equal(longTranslation.split('ترجمه فارسی کامل').length - 1, 20, 'every source chunk must appear in the assembled translation');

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
