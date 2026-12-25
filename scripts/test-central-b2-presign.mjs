import assert from 'node:assert/strict';
import { B2ProviderError, buildB2PresignedUrl, classifyB2ProviderError, getB2ProviderDiagnostic, throwB2ResponseError } from '../src/lib/central-b2.ts';
import { readFile } from 'node:fs/promises';

const signerSource = await readFile(new URL('../src/lib/central-b2.ts', import.meta.url), 'utf8');
assert.match(signerSource, /String\(env\.B2_APPLICATION_KEY \|\| ''\)\.trim\(\)/, 'B2 application key must be normalized before SigV4 signing');
assert.match(signerSource, /String\(env\.B2_KEY_ID \|\| ''\)\.trim\(\)/, 'B2 key ID must be normalized before SigV4 signing');

const providerResponse = new Response(
  '<Error><Code>AccessDenied</Code><Message>Download bandwidth or transaction cap exceeded.</Message><RequestId>req-12345</RequestId></Error>',
  { status: 403, headers: { 'x-amz-request-id': 'header-request-id' } },
);
await assert.rejects(
  () => throwB2ResponseError(providerResponse, 'read'),
  (error) => {
    assert.ok(error instanceof B2ProviderError);
    assert.equal(error.status, 403);
    assert.equal(error.providerCode, 'AccessDenied');
    assert.equal(error.requestId, 'req-12345');
    assert.equal(error.operation, 'read');
    assert.equal(error.providerMessage, 'Download bandwidth or transaction cap exceeded.');
    assert.equal(classifyB2ProviderError(error), 'B2_ACCESS_DENIED');
    assert.deepEqual(getB2ProviderDiagnostic(error), {
      providerStatus: 403,
      providerCode: 'AccessDenied',
      requestId: 'req-12345',
      operation: 'read',
      providerMessage: 'Download bandwidth or transaction cap exceeded.',
    });
    assert.ok(!error.message.includes('cap exceeded') && !error.message.includes('req-12345'));
    return true;
  },
);

const encoder = new TextEncoder();
const config = {
  endpoint: new URL('https://s3.us-east-005.backblazeb2.com'),
  bucket: 'bankresaneh-media-test',
  region: 'us-east-005',
  keyId: 'test-key-id',
  applicationKey: 'test-application-key-only',
};
const mime = 'image/png';
const checksum = 'a'.repeat(64);
const now = new Date('2026-12-11T12:00:00.000Z');

async function hmac(key, value) {
  const raw = key instanceof Uint8Array ? key : encoder.encode(key);
  const imported = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(value)));
}
async function digest(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
function toHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const result = await buildB2PresignedUrl('PUT', 'media/images/test.png', mime, checksum, 600, config, now);
assert.equal(result.signedHeaders, 'content-type;host;x-amz-meta-sha256');
assert.ok(result.canonicalRequest.includes('content-type:image/png\nhost:s3.us-east-005.backblazeb2.com\nx-amz-meta-sha256:' + checksum + '\n'));
const url = new URL(result.url);
assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), result.signedHeaders);
assert.equal(url.searchParams.has('response-content-type'), false);

const dateStamp = '20261211';
const scope = dateStamp + '/us-east-005/s3/aws4_request';
const dateKey = await hmac('AWS4' + config.applicationKey, dateStamp);
const regionKey = await hmac(dateKey, config.region);
const serviceKey = await hmac(regionKey, 's3');
const signingKey = await hmac(serviceKey, 'aws4_request');
const stringToSign = [
  'AWS4-HMAC-SHA256',
  '20261211T120000Z',
  scope,
  await digest(result.canonicalRequest),
].join('\n');
const expectedSignature = toHex(await hmac(signingKey, stringToSign));
assert.equal(url.searchParams.get('X-Amz-Signature'), expectedSignature, 'URL signature must cover the exact canonical headers');


await assert.rejects(
  () => throwB2ResponseError(new Response('<Error><Code>AccessDenied</Code><Message>denied</Message></Error>', {
    status: 403, headers: { 'x-amz-request-id': 'b2-request-123' },
  }), 'read'),
  (error) => {
    assert.ok(error instanceof B2ProviderError);
    assert.equal(error.status, 403);
    assert.equal(error.providerCode, 'AccessDenied');
    assert.equal(error.requestId, 'b2-request-123');
    assert.equal(error.operation, 'read');
    assert.equal(classifyB2ProviderError(error), 'B2_ACCESS_DENIED');
    assert.deepEqual(getB2ProviderDiagnostic(error), {
      providerStatus: 403, providerCode: 'AccessDenied', requestId: 'b2-request-123', operation: 'read', providerMessage: 'denied',
    });
    assert.ok(!error.message.includes('denied') && !error.message.includes('b2-request-123'));
    return true;
  },
);
await assert.rejects(
  () => throwB2ResponseError(new Response('<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 }), 'upload'),
  (error) => error instanceof B2ProviderError && classifyB2ProviderError(error) === 'B2_SIGNATURE_MISMATCH',
);
await assert.rejects(
  () => throwB2ResponseError(new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 }), 'read'),
  (error) => error instanceof B2ProviderError && classifyB2ProviderError(error) === 'B2_OBJECT_NOT_FOUND',
);

const get = await buildB2PresignedUrl('GET', 'media/images/test.png', '', '', 600, config, now);
assert.equal(get.signedHeaders, 'host');
assert.ok(get.canonicalRequest.includes('host:s3.us-east-005.backblazeb2.com\n'));

process.stdout.write('PASS: B2 PUT presigning canonically signs Content-Type and x-amz-meta-sha256; GET signing remains host-only.\n');
