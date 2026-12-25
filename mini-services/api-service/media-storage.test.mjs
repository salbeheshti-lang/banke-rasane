import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMediaStorageProvider } from './media-storage.mjs';

test('media storage requires complete Backblaze B2 configuration in every environment', () => {
  assert.throws(
    () => resolveMediaStorageProvider({ NODE_ENV: 'development' }),
    /Backblaze B2 is required.*Local filesystem storage is disabled/
  );
  assert.throws(
    () => resolveMediaStorageProvider({ NODE_ENV: 'test' }),
    /Backblaze B2 is required.*Local filesystem storage is disabled/
  );
  assert.throws(
    () => resolveMediaStorageProvider({ B2_ENDPOINT: 'https://s3.example.com' }),
    /B2_BUCKET, B2_REGION, B2_KEY_ID, B2_APPLICATION_KEY/
  );
});

test('media storage selects B2 when all required credentials are present', () => {
  assert.equal(resolveMediaStorageProvider({
    B2_ENDPOINT: 'https://s3.example.com',
    B2_BUCKET: 'bankresaneh-media',
    B2_REGION: 'us-east-005',
    B2_KEY_ID: 'test-key',
    B2_APPLICATION_KEY: 'test-secret',
  }), 'b2');
});
