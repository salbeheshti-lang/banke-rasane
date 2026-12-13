import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackblazeB2Storage } from './backblaze-b2-storage.mjs';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('B2 storage refuses incomplete credentials before network access', async () => {
  const storage = createBackblazeB2Storage({ endpoint:'https://s3.us-east-005.backblazeb2.com', bucket:'bankresaneh-media-test', region:'us-east-005' });
  await assert.rejects(storage.init(), /B2_KEY_ID/);
});

test('B2 storage signs requests and supports upload, range read, manifest and delete', async () => {
  const objects = new Map();
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    calls.push({ method:init.method, key, headers:new Headers(init.headers) });
    if (init.method === 'GET' && url.searchParams.has('list-type')) {
      const contents = [...objects.entries()].map(([name, item]) =>
        '<Contents><Key>' + name + '</Key><Size>' + item.bytes.length + '</Size><LastModified>2026-12-09T00:00:00.000Z</LastModified><ETag>"test"</ETag></Contents>'
      ).join('');
      return new Response('<?xml version="1.0"?><ListBucketResult>' + contents + '</ListBucketResult>', { status:200 });
    }
    if (init.method === 'PUT') {
      objects.set(key, { bytes:Buffer.from(init.body), headers:new Headers(init.headers) });
      return new Response(null, { status:200 });
    }
    if (init.method === 'HEAD') {
      const item = objects.get(key);
      if (!item) return new Response(null, { status:404 });
      const headers = new Headers(item.headers);
      headers.set('content-length', String(item.bytes.length));
      return new Response(null, { status:200, headers });
    }
    if (init.method === 'GET') {
      const item = objects.get(key);
      if (!item) return new Response('missing', { status:404 });
      const range = new Headers(init.headers).get('range');
      if (range) {
        const match = range.match(/bytes=(\d+)-(\d+)/);
        const bytes = item.bytes.subarray(Number(match[1]), Number(match[2]) + 1);
        return new Response(bytes, { status:206 });
      }
      return new Response(item.bytes, { status:200 });
    }
    if (init.method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status:204 });
    }
    return new Response('unexpected', { status:400 });
  };

  const storage = createBackblazeB2Storage({
    endpoint:'https://s3.us-east-005.backblazeb2.com',
    bucket:'bankresaneh-media-test',
    region:'us-east-005',
    keyId:'test-key-id',
    applicationKey:'test-application-key',
  });
  await storage.init();
  const saved = await storage.store('images', Buffer.from('sample-image'), 'image/png');
  assert.equal(saved.ok, true);
  assert.equal(saved.category, 'images');
  assert.equal(saved.size, 12);
  const duplicate = await storage.store('images', Buffer.from('replacement'), 'image/png', { id:saved.id });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.status, 409);
  const info = await storage.getInfo(saved.id);
  assert.equal(info.mime, 'image/png');
  assert.equal(info.category, 'images');
  const full = await storage.get(saved.id);
  assert.equal(full.bytes.toString(), 'sample-image');
  assert.equal(full.size, 12);
  const partial = await storage.readRange(saved.id, 0, 5);
  assert.equal(partial.bytes.toString(), 'sample');
  const manifest = await storage.manifest();
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].id, saved.id);
  const socialVideo = await storage.store('social-videos', Buffer.from('video'), 'video/mp4');
  assert.equal(socialVideo.ok, true);
  assert.equal(socialVideo.category, 'social-videos');
  assert.equal((await storage.getInfo(socialVideo.id)).category, 'social-videos');
  assert.equal((await storage.stats()).usedBytes, 17);
  assert.equal(await storage.remove(saved.id), true);

  const raceId = '11111111-1111-4111-8111-111111111111';
  const raced = await Promise.all([
    storage.store('images', Buffer.from('first-writer'), 'image/png', { id:raceId }),
    storage.store('images', Buffer.from('second-writer'), 'image/png', { id:raceId }),
  ]);
  assert.equal(raced.filter(result => result.ok).length, 1);
  assert.equal(raced.filter(result => result.status === 409).length, 1);
  assert.equal([...objects.keys()].filter(key => key.endsWith(raceId + '.png')).length, 1);
  assert.ok(calls.every(call => call.headers.has('authorization')));
});
