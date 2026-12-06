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

test('optimizes an uploaded SVG logo into WebP without browser decoding', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#167a50"/></svg>');
  const output = await optimizeImageBuffer(svg);
  assert.equal(output.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(output.subarray(8, 12).toString('ascii'), 'WEBP');
});

test('rejects unsupported uploaded file bytes', async () => {
  await assert.rejects(() => optimizeImageBuffer(Buffer.from('not an image')));
});

test('imports a direct Wikimedia image and optimizes it to WebP', async () => {
  const result = await importImageFromUrl(
    'https://upload.wikimedia.org/wikipedia/commons/test-image.png',
    async () => imageResponse(),
  );
  assert.equal(result.status, 200);
  assert.match(result.body.dataUrl, /^data:image\/webp;base64,/);
  assert.ok(result.body.size > 0 && result.body.size <= 2 * 1024 * 1024);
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

test('still imports the Wikipedia summary image when the pageimages fallback returns garbage', async () => {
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
    // The resolver now calls OMDb (not IMDb HTML) because IMDb pages are behind
    // Cloudflare bot protection. Mock the OMDb JSON response.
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

test('rejects redirect to an unapproved image host', async () => {
  const result = await importImageFromUrl(
    'https://upload.wikimedia.org/wikipedia/commons/test-image.png',
    async () => new Response(null, {
      status: 302,
      headers: { location: 'https://evil.example/private.png' },
    }),
  );
  assert.equal(result.status, 400);
});

test('rejects arbitrary source hosts before making a network request', async () => {
  let called = false;
  const result = await importImageFromUrl('https://evil.example/image.png', async () => {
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
      for (let index = 0; index < 6; index++) controller.enqueue(chunk);
      controller.close();
    },
  });
  const result = await importImageFromUrl(
    'https://upload.wikimedia.org/wikipedia/commons/oversized.png',
    async () => new Response(body, { status: 200, headers: { 'content-type': 'image/png' } }),
  );
  assert.equal(result.status, 413);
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
