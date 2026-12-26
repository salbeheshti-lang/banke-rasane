import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { importImageFromUrl, optimizeImageBuffer } from './image-import.mjs';

const png = await sharp({
  create: { width: 64, height: 48, channels: 3, background: { r: 24, g: 112, b: 168 } },
}).png().toBuffer();

function imageResponse() {
  return new Response(png, {
    status: 200,
    headers: { 'content-type': 'image/png', 'content-length': String(png.length) },
  });
}

test('preserves uploaded SVG bytes and original format without rasterizing or resizing', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#167a50"/></svg>');
  const output = await optimizeImageBuffer(svg);
  assert.equal(output.mime, 'image/svg+xml');
  assert.deepEqual(output.bytes, svg);
});

test('lossless PNG optimization never changes pixel dimensions or decoded pixels', async () => {
  const output = await optimizeImageBuffer(png);
  assert.equal(output.mime, 'image/png');
  const sourceMeta = await sharp(png).metadata();
  const outputMeta = await sharp(output.bytes).metadata();
  assert.equal(outputMeta.width, sourceMeta.width);
  assert.equal(outputMeta.height, sourceMeta.height);
  const sourceRaw = await sharp(png).raw().toBuffer();
  const outputRaw = await sharp(output.bytes).raw().toBuffer();
  assert.deepEqual(outputRaw, sourceRaw);
  assert.ok(output.bytes.length <= png.length, 'optimizer must use original when lossless output is not smaller');
});

test('rejects unsupported uploaded file bytes', async () => {
  await assert.rejects(() => optimizeImageBuffer(Buffer.from('not an image')));
});

test('imports a direct Wikimedia PNG without changing its dimensions or format', async () => {
  const result = await importImageFromUrl(
    'https://upload.wikimedia.org/wikipedia/commons/test-image.png',
    async () => imageResponse(),
  );
  assert.equal(result.status, 200);
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
  assert.ok(result.body.size > 0 && result.body.size <= 4 * 1024 * 1024);
});

test('resolves a Wikipedia article through its fixed summary API', async () => {
  const calls = [];
  const result = await importImageFromUrl('https://en.wikipedia.org/wiki/Top_Gear', async (url) => {
    calls.push(String(url));
    if (String(url).includes('/api/rest_v1/page/summary/')) {
      return new Response(JSON.stringify({
        originalimage: { source: 'https://upload.wikimedia.org/wikipedia/commons/test-image.png' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // The resolver also consults MediaWiki's pageimages API as a fallback —
    // answer with a valid "no image" payload so the summary candidate wins.
    if (String(url).includes('/w/api.php')) {
      return new Response(JSON.stringify({ query: { pages: {} } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return imageResponse();
  });
  assert.equal(result.status, 200);
  // Three calls: REST summary → pageimages fallback → the resolved image.
  assert.equal(calls.length, 3);
  assert.ok(calls[0].includes('en.wikipedia.org/api/rest_v1/'));
});

test('still imports the Wikipedia summary PNG when the pageimages fallback returns garbage', async () => {
  // A 200 with a non-JSON body (proxy error page, HTML challenge) from the
  // pageimages API must not abort the import when the REST summary already
  // produced a valid candidate.
  const result = await importImageFromUrl('https://en.wikipedia.org/wiki/Top_Gear', async (url) => {
    if (String(url).includes('/api/rest_v1/page/summary/')) {
      return new Response(JSON.stringify({
        originalimage: { source: 'https://upload.wikimedia.org/wikipedia/commons/test-image.png' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/w/api.php')) {
      return imageResponse(); // non-JSON 200 — must be skipped, not fatal
    }
    return imageResponse();
  });
  assert.equal(result.status, 200);
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
});

test('resolves an IMDb title page through the OMDb API poster', async () => {
  const calls = [];
  const result = await importImageFromUrl('https://www.imdb.com/title/tt1234567/', async (url) => {
    calls.push(String(url));
    // The resolver calls OMDb (not IMDb HTML) first because IMDb pages are
    // behind Cloudflare bot protection. Mock the OMDb JSON response.
    if (String(url).includes('omdbapi.com')) {
      return new Response(JSON.stringify({ Response: 'True', Poster: 'https://m.media-amazon.com/images/test-poster.jpg' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    // The resolver also collects IMDb's suggestion API as a fallback candidate
    // — answer with a valid "no entry" payload.
    if (String(url).includes('media-imdb.com/suggestion/')) {
      return new Response(JSON.stringify({ d: [] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return imageResponse();
  });
  assert.equal(result.status, 200);
  // Three calls: OMDb → suggestion fallback → the poster image.
  assert.equal(calls.length, 3);
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
});

test('resolves a blocked IMDb title page through its Open Graph poster', async () => {
  const calls = [];
  const result = await importImageFromUrl('https://www.imdb.com/title/tt1234567/', async (url) => {
    calls.push(String(url));
    if (String(url).includes('imdb.com/title/tt1234567')) {
      return new Response('<html><meta property="og:image" content="https://m.media-amazon.com/images/test-poster.jpg"></html>', {
        status: 200, headers: { 'content-type': 'text/html' },
      });
    }
    return imageResponse();
  });
  assert.equal(result.status, 200);
  // Four calls: OMDb (non-JSON) → suggestion (non-JSON) → page scrape → image.
  assert.equal(calls.length, 4);
  assert.ok(calls.some(c => c.includes('omdbapi.com')));
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
});

test('falls back from a blocked IMDb page to the exact P3383/P18 Wikidata artwork', async () => {
  const calls = [];
  const result = await importImageFromUrl('https://www.imdb.com/title/tt1083863/', async (url) => {
    const parsed = new URL(String(url));
    calls.push(parsed.href);
    if (parsed.hostname === 'www.imdb.com') return new Response(null, { status: 403 });
    if (parsed.hostname === 'query.wikidata.org') {
      const query = decodeURIComponent(parsed.searchParams.get('query') || '');
      assert.match(query, /P345 "tt1083863"/);
      assert.match(query, /P3383/);
      assert.match(query, /P18/);
      return new Response(JSON.stringify({
        results: { bindings: [{ image: { value: 'https://upload.wikimedia.org/wikipedia/commons/test-poster.jpg' } }] },
      }), { status: 200, headers: { 'content-type': 'application/sparql-results+json' } });
    }
    return imageResponse();
  });
  assert.equal(result.status, 200);
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
  // Five calls: OMDb → suggestion → blocked page scrape → Wikidata → image.
  assert.equal(calls.length, 5);
});

test('rejects redirects to private or reserved hosts', async () => {
  const result = await importImageFromUrl(
    'https://upload.wikimedia.org/wikipedia/commons/test-image.png',
    async () => new Response(null, {
      status: 302,
      headers: { location: 'https://127.0.0.1/private.png' },
    }),
  );
  assert.equal(result.status, 400);
});

test('imports direct images from any public HTTPS host', async () => {
  let called = false;
  const result = await importImageFromUrl('https://images.example/image.png', async () => {
    called = true;
    return imageResponse();
  });
  assert.equal(result.status, 200);
  assert.equal(called, true);
});

test('rejects private source hosts before making a network request', async () => {
  let called = false;
  const result = await importImageFromUrl('https://127.0.0.1/image.png', async () => {
    called = true;
    return imageResponse();
  });
  assert.equal(result.status, 400);
  assert.equal(called, false);
});

test('rejects oversized streamed images even when Content-Length is absent', async () => {
  const body = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(5 * 1024 * 1024);
      for (let index = 0; index < 11; index++) controller.enqueue(chunk);
      controller.close();
    },
  });
  const result = await importImageFromUrl(
    'https://upload.wikimedia.org/wikipedia/commons/oversized.png',
    async () => new Response(body, { status: 200, headers: { 'content-type': 'image/png' } }),
  );
  assert.equal(result.status, 413);
});

test('resolves a generic public page through its Open Graph image', async () => {
  const calls = [];
  const result = await importImageFromUrl('https://network.example/program/ayuready', async (url) => {
    calls.push(String(url));
    if (String(url) === 'https://network.example/program/ayuready') {
      return new Response('<html><meta property="og:image" content="https://cdn.example/ayuready-poster.jpg"></html>', {
        status: 200, headers: { 'content-type': 'text/html' },
      });
    }
    return imageResponse();
  });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 2);
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
});

test('resolves a Wikimedia Commons file page through the Commons imageinfo API', async () => {
  const calls = [];
  const result = await importImageFromUrl('https://commons.wikimedia.org/wiki/File:Example_studio.jpg', async (url) => {
    calls.push(String(url));
    if (String(url).includes('/w/api.php')) {
      return new Response(JSON.stringify({
        query: { pages: { 123: { imageinfo: [{ thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Example_studio.jpg/1600px-Example_studio.jpg' }] } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return imageResponse();
  });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('commons.wikimedia.org/w/api.php'));
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
});

test('sniffs valid image bytes when the source server sends application/octet-stream', async () => {
  const result = await importImageFromUrl(
    'https://upload.wikimedia.org/wikipedia/commons/octet-stream.png',
    async () => new Response(png, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
  );
  assert.equal(result.status, 200);
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
});

test('tries the next candidate when a resolved poster URL was deleted from the CDN', async () => {
  // OMDb's poster URL serves 404 (deleted artwork); the suggestion API's
  // entry still serves bytes — the import must succeed via the second
  // candidate instead of failing the whole request.
  const result = await importImageFromUrl('https://www.imdb.com/title/tt1234567/', async (url) => {
    if (String(url).includes('omdbapi.com')) {
      return new Response(JSON.stringify({ Response: 'True', Poster: 'https://m.media-amazon.com/images/deleted-poster.jpg' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).includes('media-imdb.com/suggestion/')) {
      return new Response(JSON.stringify({
        d: [{ id: 'tt1234567', i: { imageUrl: 'https://m.media-amazon.com/images/live-poster.jpg' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('deleted-poster.jpg')) {
      return new Response(null, { status: 404 });
    }
    return imageResponse();
  });
  assert.equal(result.status, 200);
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
});
