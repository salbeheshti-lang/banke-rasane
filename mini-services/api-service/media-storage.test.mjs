import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMediaStorage, resolveMediaStorageProvider } from './media-storage.mjs';

test('stores, reads, accounts for, and deletes files inside the 100 GiB category tree', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bankresaneh-media-'));
  try {
    const storage = createMediaStorage({ root, limitBytes: 32 });
    await storage.init();
    const saved = await storage.store('images', Buffer.from('poster'), 'image/jpeg');
    assert.equal(saved.ok, true);
    assert.equal(saved.category, 'images');
    assert.equal(saved.size, 6);
    assert.match(saved.url, /^\/api\/media\/[0-9a-f-]{36}$/);
    const duplicate = await storage.store('images', Buffer.from('replacement'), 'image/jpeg', { id:saved.id });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.status, 409);
    assert.equal((await storage.get(saved.id)).bytes.toString(), 'poster');
    const socialVideo = await storage.store('social-videos', Buffer.from('clip'), 'video/mp4');
    assert.equal(socialVideo.ok, true);
    assert.equal(socialVideo.category, 'social-videos');
    const loaded = await storage.get(saved.id);
    assert.equal(loaded.mime, 'image/jpeg');
    assert.equal(loaded.bytes.toString(), 'poster');
    const stats = await storage.stats();
    assert.equal(stats.usedBytes, 10);
    assert.equal(stats.byCategory.images, 6);
    assert.equal(stats.limitBytes, 32);
    const manifest = await storage.manifest();
    assert.equal(manifest.length, 2);
    assert.equal(manifest[0].id, saved.id);
    assert.equal(manifest[0].sha256, saved.sha256);
    assert.equal(await storage.remove(saved.id), true);
    assert.equal(await storage.get(saved.id), null);
    assert.equal((await storage.stats()).usedBytes, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('serializes concurrent writes so the hard quota cannot be exceeded', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bankresaneh-media-quota-'));
  try {
    const storage = createMediaStorage({ root, limitBytes: 16 });
    await storage.init();
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      storage.store('videos', Buffer.alloc(4, 1), 'video/mp4')
    ));
    assert.equal(results.filter(result => result.ok).length, 4);
    assert.equal(results.filter(result => result.status === 413).length, 4);
    assert.equal((await storage.stats()).usedBytes, 16);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects unsupported MIME types, invalid categories, and path traversal IDs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bankresaneh-media-validation-'));
  try {
    const storage = createMediaStorage({ root, limitBytes: 32 });
    await storage.init();
    assert.equal((await storage.store('images', Buffer.from('x'), 'text/html')).status, 415);
    assert.equal((await storage.store('../outside', Buffer.from('x'), 'image/jpeg')).status, 400);
    assert.equal(await storage.get('../../etc/passwd'), null);
    assert.equal(await storage.remove('../../etc/passwd'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects symlinked category directories that escape the storage root', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bankresaneh-media-symlink-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'bankresaneh-media-outside-'));
  try {
    const storage = createMediaStorage({ root, limitBytes: 32 });
    await storage.init();
    await rm(path.join(root, 'images'), { recursive: true, force: true });
    await symlink(outside, path.join(root, 'images'), 'dir');
    await assert.rejects(() => storage.init(), /symlink|real directory|escapes/i);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('uses local storage only for explicit non-production environments', () => {
  assert.equal(resolveMediaStorageProvider({ NODE_ENV: 'development' }), 'local');
  assert.equal(resolveMediaStorageProvider({ NODE_ENV: 'test' }), 'local');
});

test('fails closed in production instead of writing to ephemeral local disk', () => {
  assert.throws(
    () => resolveMediaStorageProvider({ NODE_ENV: 'production' }),
    /Production media storage requires Backblaze B2/
  );
});

test('rejects partial B2 configuration instead of silently falling back to local disk', () => {
  assert.throws(
    () => resolveMediaStorageProvider({ B2_ENDPOINT: 'https://s3.example.com' }),
    /B2_BUCKET, B2_REGION, B2_KEY_ID, B2_APPLICATION_KEY/
  );
});

test('selects B2 only when all required credentials are present', () => {
  assert.equal(resolveMediaStorageProvider({
    B2_ENDPOINT: 'https://s3.example.com',
    B2_BUCKET: 'bankresaneh-media',
    B2_REGION: 'us-east-005',
    B2_KEY_ID: 'test-key',
    B2_APPLICATION_KEY: 'test-secret',
  }), 'b2');
});
