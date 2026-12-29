import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { getCloudflareContext } from '@opennextjs/cloudflare';

type B2Env = {
  B2_ENDPOINT?: string;
  B2_BUCKET?: string;
  B2_REGION?: string;
  B2_KEY_ID?: string;
  B2_APPLICATION_KEY?: string;
};

const encoder = new TextEncoder();
const CATEGORIES = ['images', 'videos', 'social-videos', 'pdf', 'documents', 'backups'] as const;
const MAX_BYTES: Record<string, number> = {
  images: 50 * 1024 * 1024,
  videos: 200 * 1024 * 1024,
  'social-videos': 12 * 1024 * 1024,
  pdf: 100 * 1024 * 1024,
  documents: 200 * 1024 * 1024,
  backups: 10 * 1024 * 1024 * 1024,
};
const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif','image/avif':'avif',
  'video/mp4':'mp4','video/webm':'webm','application/pdf':'pdf',
  'application/msword':'doc','application/vnd.openxmlformats-officedocument.wordprocessingml.document':'docx',
  'application/vnd.ms-excel':'xls','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'xlsx',
  'application/vnd.ms-powerpoint':'ppt','application/vnd.openxmlformats-officedocument.presentationml.presentation':'pptx',
  'text/plain':'txt','text/csv':'csv','application/zip':'zip','application/x-sqlite3':'sqlite',
  'application/vnd.sqlite3':'sqlite','application/octet-stream':'bin',
};

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((v) => v.toString(16).padStart(2, '0')).join('');
}
async function sha256(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}
async function hmac(key: ArrayBuffer | Uint8Array, value: string): Promise<ArrayBuffer> {
  const rawKey = key instanceof Uint8Array ? Uint8Array.from(key).buffer as ArrayBuffer : key;
  const imported = await crypto.subtle.importKey('raw', rawKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', imported, encoder.encode(value));
}
function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function amzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}
function canonicalQuery(entries: Array<[string, string]>): string {
  return entries.map(([k, v]) => [awsEncode(k), awsEncode(v)] as const)
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
    .map(([k, v]) => k + '=' + v).join('&');
}

export async function getB2Config(): Promise<{ endpoint: URL; bucket: string; region: string; keyId: string; applicationKey: string }> {
  const env = getCloudflareContext().env as B2Env;
  // Cloudflare secrets can be pasted with surrounding whitespace; trim every
  // credential/config value before constructing SigV4 requests.
  const endpoint = new URL(String(env.B2_ENDPOINT || '').trim());
  const bucket = String(env.B2_BUCKET || '').trim();
  const region = String(env.B2_REGION || '').trim();
  const keyId = String(env.B2_KEY_ID || '').trim();
  const applicationKey = String(env.B2_APPLICATION_KEY || '').trim();
  if (endpoint.protocol !== 'https:' || endpoint.pathname !== '/' || endpoint.search || endpoint.hash ||
      !bucket || !region || !keyId || !applicationKey) {
    throw new Error('Backblaze B2 is not fully configured');
  }
  return { endpoint, bucket, region, keyId, applicationKey };
}

async function signatureKey(secret: string, date: string, region: string): Promise<ArrayBuffer> {
  const dateKey = await hmac(encoder.encode('AWS4' + secret), date);
  const regionKey = await hmac(dateKey, region);
  const serviceKey = await hmac(regionKey, 's3');
  return hmac(serviceKey, 'aws4_request');
}

export async function buildB2PresignedUrl(
  method: 'GET' | 'PUT',
  key: string,
  mime: string,
  checksum: string,
  expiresSeconds: number,
  cfg: { endpoint: URL; bucket: string; region: string; keyId: string; applicationKey: string },
  now = new Date(),
): Promise<{ url: string; canonicalRequest: string; signedHeaders: string }> {
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  const timestamp = amzDate(now);
  const scope = dateStamp + '/' + cfg.region + '/s3/aws4_request';
  const uri = '/' + awsEncode(cfg.bucket) + '/' + key.split('/').map(awsEncode).join('/');
  const signedHeaders = method === 'PUT' ? 'content-type;host;x-amz-meta-sha256' : 'host';
  const entries: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', cfg.keyId + '/' + scope],
    ['X-Amz-Date', timestamp],
    ['X-Amz-Expires', String(expiresSeconds)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  let canonicalHeaders = 'host:' + cfg.endpoint.host + '\n';
  if (method === 'PUT') {
    const normalizedMime = mime.trim().toLowerCase();
    const normalizedChecksum = checksum.trim().toLowerCase();
    if (!normalizedMime || !/^[a-f0-9]{64}$/.test(normalizedChecksum)) {
      throw new Error('A valid MIME type and SHA-256 are required for upload signing');
    }
    // SigV4 requires a canonical value for every header named in
    // X-Amz-SignedHeaders, in the same sorted order. Omitting either value
    // produces a presigned URL that B2 rejects with SignatureDoesNotMatch.
    canonicalHeaders = 'content-type:' + normalizedMime + '\n' +
      'host:' + cfg.endpoint.host + '\n' +
      'x-amz-meta-sha256:' + normalizedChecksum + '\n';
  }
  const query = canonicalQuery(entries);
  const canonicalRequest = [method, uri, query, canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, await sha256(canonicalRequest)].join('\n');
  const signature = hex(await hmac(await signatureKey(cfg.applicationKey, dateStamp, cfg.region), stringToSign));
  return { url: cfg.endpoint.origin + uri + '?' + query + '&X-Amz-Signature=' + signature, canonicalRequest, signedHeaders };
}

export async function presignB2(method: 'GET' | 'PUT', key: string, mime = '', checksum = '', expiresSeconds = 600): Promise<string> {
  const cfg = await getB2Config();
  const result = await buildB2PresignedUrl(method, key, mime, checksum, expiresSeconds, cfg);
  return result.url;
}


function decodeXmlValue(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

export type B2ListedObject = { key: string; size: number; lastModified: string };
export async function listB2Objects(prefix = '', maxObjects = 10000): Promise<{ objects: B2ListedObject[]; complete: boolean }> {
  const cfg = await getB2Config();
  const objects: B2ListedObject[] = [];
  let continuationToken = '';
  let complete = false;
  for (let page = 0; page < 10 && objects.length < Math.max(1, Math.min(10000, maxObjects)); page++) {
    const now = new Date();
    const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
    const timestamp = amzDate(now);
    const scope = dateStamp + '/' + cfg.region + '/s3/aws4_request';
    const uri = '/' + awsEncode(cfg.bucket);
    const entries: Array<[string, string]> = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', cfg.keyId + '/' + scope],
      ['X-Amz-Date', timestamp],
      ['X-Amz-Expires', '60'],
      ['X-Amz-SignedHeaders', 'host'],
      ['list-type', '2'],
      ['max-keys', String(Math.min(1000, Math.max(1, maxObjects - objects.length)))],
    ];
    if (prefix) entries.push(['prefix', prefix]);
    if (continuationToken) entries.push(['continuation-token', continuationToken]);
    const query = canonicalQuery(entries);
    const canonicalRequest = ['GET', uri, query, 'host:' + cfg.endpoint.host + '\n', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, await sha256(canonicalRequest)].join('\n');
    const signature = hex(await hmac(await signatureKey(cfg.applicationKey, dateStamp, cfg.region), stringToSign));
    const response = await fetch(cfg.endpoint.origin + uri + '?' + query + '&X-Amz-Signature=' + signature, {
      signal: AbortSignal.timeout(15000), cache: 'no-store',
    });
    if (!response.ok) {
      const details = await getB2ProviderErrorDetails(response, 'LIST_OBJECTS');
      throw new Error('B2_LIST_OBJECTS_FAILED_' + details.status + '_' + details.code);
    }
    const xml = await response.text();
    for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const block = match[1];
      const key = decodeXmlValue(block.match(/<Key>([\s\S]*?)<\/Key>/)?.[1] || '');
      const size = Number(block.match(/<Size>(\d+)<\/Size>/)?.[1] || 0);
      const lastModified = block.match(/<LastModified>([\s\S]*?)<\/LastModified>/)?.[1] || '';
      if (key && Number.isSafeInteger(size) && size >= 0) objects.push({ key, size, lastModified });
      if (objects.length >= maxObjects) break;
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml);
    const token = decodeXmlValue(xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/i)?.[1] || '');
    if (!truncated) { complete = true; break; }
    if (!token || token === continuationToken) break;
    continuationToken = token;
  }
  return { objects, complete };
}

export async function b2Head(key: string): Promise<{ size: number; mime: string; checksum: string } | null> {
  // Backblaze's S3-compatible HEAD authorization has returned 403 in the QA
  // Worker even though the same credentials can PUT and GET the object.
  // Use a short-lived presigned GET with a one-byte range instead. This checks
  // the real object metadata without downloading the full image/video.
  const url = await presignB2('GET', key, '', '', 60);
  const response = await fetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' } });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.ok) {
    const details = await getB2ProviderErrorDetails(response, 'VERIFY_GET');
    await response.body?.cancel().catch(() => {});
    throw b2ProviderError(details, 'VERIFY_GET');
  }
  const contentRange = response.headers.get('content-range') || '';
  const rangeMatch = contentRange.match(/\/(\d+)$/);
  const size = rangeMatch ? Number(rangeMatch[1]) : Number(response.headers.get('content-length') || 0);
  const result = {
    size,
    mime: response.headers.get('content-type') || 'application/octet-stream',
    checksum: response.headers.get('x-amz-meta-sha256') || '',
  };
  await response.body?.cancel().catch(() => {});
  return result;
}

export async function deleteB2Object(key: string): Promise<void> {
  const cfg = await getB2Config();
  const uri = '/' + awsEncode(cfg.bucket) + '/' + key.split('/').map(awsEncode).join('/');
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  const timestamp = amzDate(now);
  const payload = await sha256('');
  const headers = 'host:' + cfg.endpoint.host + '\n' + 'x-amz-content-sha256:' + payload + '\n' + 'x-amz-date:' + timestamp + '\n';
  const names = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = ['DELETE', uri, '', headers, names, payload].join('\n');
  const scope = dateStamp + '/' + cfg.region + '/s3/aws4_request';
  const toSign = ['AWS4-HMAC-SHA256', timestamp, scope, await sha256(canonical)].join('\n');
  const signature = hex(await hmac(await signatureKey(cfg.applicationKey, dateStamp, cfg.region), toSign));
  const authorization = 'AWS4-HMAC-SHA256 Credential=' + cfg.keyId + '/' + scope + ', SignedHeaders=' + names + ', Signature=' + signature;
  const response = await fetch(cfg.endpoint.origin + uri, { method: 'DELETE', headers: { Authorization: authorization, 'x-amz-date': timestamp, 'x-amz-content-sha256': payload } });
  if (!response.ok && response.status !== 404) throw new Error('B2 delete failed (' + response.status + ')');
}


export async function verifyB2ObjectSha256(
  key: string,
  expectedSize: number,
  expectedSha256: string,
  expectedMime?: string,
): Promise<boolean> {
  // One full GET supplies object metadata and the bytes needed for SHA-256.
  // Upload callers no longer need a separate ranged b2Head() request first.
  const url = await presignB2('GET', key, '', '', 600);
  const response = await fetch(url, { method: 'GET' });
  if (!response.ok) throw b2ProviderError(await getB2ProviderErrorDetails(response, 'SHA256_GET'), 'SHA256_GET');
  if (!response.body) throw new Error('B2_EMPTY_RESPONSE_SHA256_GET');

  if (expectedMime) {
    const actualMime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const storedChecksum = (response.headers.get('x-amz-meta-sha256') || '').trim().toLowerCase();
    if (actualMime !== expectedMime.trim().toLowerCase() || storedChecksum !== expectedSha256.toLowerCase()) {
      await response.body.cancel().catch(() => {});
      return false;
    }
  }

  const reader = response.body.getReader();
  const hash = nobleSha256.create();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > expectedSize) {
        await reader.cancel();
        return false;
      }
      hash.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  const digest = [...hash.digest()].map((value) => value.toString(16).padStart(2, '0')).join('');
  return size === expectedSize && digest === expectedSha256.toLowerCase();
}

export const CENTRAL_MEDIA_CATEGORIES = CATEGORIES;
export const CENTRAL_MEDIA_MAX_BYTES = MAX_BYTES;
export const CENTRAL_MEDIA_MIME_EXTENSIONS = MIME_EXTENSIONS;


export async function getB2ProviderErrorDetails(response: Response, operation: string): Promise<{ operation: string; status: number; code: string; providerMessage: string; requestId: string }> {
  // Read only a clone; never log response bodies, credentials, signatures, or object URLs.
  const body = await response.clone().text().catch(() => '');
  const code = body.match(/<Code>([^<]{1,100})<\/Code>/i)?.[1] ||
    response.headers.get('x-amz-error-code') || 'UNKNOWN';
  const message = body.match(/<Message>([\s\S]{1,500}?)<\/Message>/i)?.[1] || '';
  const requestId = body.match(/<(?:RequestId|RequestID)>([^<]{1,160})<\/(?:RequestId|RequestID)>/i)?.[1] ||
    response.headers.get('x-amz-request-id') || response.headers.get('x-bz-request-id') || '';
  const safeText = (value: string) => value.replace(/[\r\n\t]+/g, ' ').replace(/[^A-Za-z0-9 ._:/=-]/g, '').trim().slice(0, 240);
  const safeIdentifier = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 100);
  return {
    operation: safeIdentifier(operation) || 'UNKNOWN',
    status: response.status,
    code: safeIdentifier(code) || 'UNKNOWN',
    providerMessage: safeText(message) || 'NO_PROVIDER_MESSAGE',
    requestId: safeIdentifier(requestId),
  };
}

function b2ProviderError(details: { status: number; code: string; requestId: string }, operation: string): Error {
  return new Error('B2_PROVIDER_ERROR_' + operation + '_' + details.status + '_' + details.code + '_' + (details.requestId || 'NO_REQUEST_ID'));
}

function xmlText(xml: string, tag: string): string {
  const match = xml.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'));
  if (!match) return '';
  return match[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

/**
 * Enumerate the actual S3-compatible bucket contents using ListObjectsV2.
 * This function is read-only: it issues signed GET requests only and never
 * returns object keys or metadata to the caller.
 */
export async function auditB2Bucket(maxPages = 1000): Promise<{
  bucket: string;
  objectCount: number;
  totalBytes: number;
  pagesScanned: number;
  complete: boolean;
  byPrefix: Record<string, { objectCount: number; totalBytes: number }>;
}> {
  const cfg = await getB2Config();
  const safeMaxPages = Math.max(1, Math.min(1000, Math.floor(maxPages)));
  const bucketPath = '/' + awsEncode(cfg.bucket);
  let continuationToken = '';
  let objectCount = 0;
  let totalBytes = 0;
  let pagesScanned = 0;
  let complete = false;
  const byPrefix: Record<string, { objectCount: number; totalBytes: number }> = {};

  while (pagesScanned < safeMaxPages) {
    const entries: Array<[string, string]> = [['list-type', '2'], ['max-keys', '1000']];
    if (continuationToken) entries.push(['continuation-token', continuationToken]);
    const query = canonicalQuery(entries);
    const now = new Date();
    const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
    const timestamp = amzDate(now);
    const payloadHash = await sha256('');
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalHeaders = 'host:' + cfg.endpoint.host + '\n' +
      'x-amz-content-sha256:' + payloadHash + '\n' +
      'x-amz-date:' + timestamp + '\n';
    const canonicalRequest = ['GET', bucketPath, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = dateStamp + '/' + cfg.region + '/s3/aws4_request';
    const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, await sha256(canonicalRequest)].join('\n');
    const signature = hex(await hmac(await signatureKey(cfg.applicationKey, dateStamp, cfg.region), stringToSign));
    const authorization = 'AWS4-HMAC-SHA256 Credential=' + cfg.keyId + '/' + scope +
      ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
    const response = await fetch(cfg.endpoint.origin + bucketPath + '?' + query, {
      method: 'GET',
      headers: {
        Authorization: authorization,
        'x-amz-date': timestamp,
        'x-amz-content-sha256': payloadHash,
      },
      cache: 'no-store',
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error('B2 bucket listing failed (' + response.status + '): ' + body.slice(0, 300));
    }
    const contents = body.match(/<Contents>[\s\S]*?<\/Contents>/g) || [];
    for (const item of contents) {
      const key = xmlText(item, 'Key');
      const size = Number(xmlText(item, 'Size'));
      if (!key || !Number.isSafeInteger(size) || size < 0) {
        throw new Error('B2 bucket listing returned an invalid object entry');
      }
      objectCount += 1;
      totalBytes += size;
      const parts = key.split('/');
      const prefix = parts.length > 1 ? parts[0] + '/' + parts[1] : '(root)';
      const bucket = byPrefix[prefix] || { objectCount: 0, totalBytes: 0 };
      bucket.objectCount += 1;
      bucket.totalBytes += size;
      byPrefix[prefix] = bucket;
    }
    pagesScanned += 1;
    const truncated = xmlText(body, 'IsTruncated') === 'true';
    if (!truncated) {
      complete = true;
      break;
    }
    continuationToken = xmlText(body, 'NextContinuationToken');
    if (!continuationToken) throw new Error('B2 bucket listing omitted its continuation token');
  }

  return { bucket: cfg.bucket, objectCount, totalBytes, pagesScanned, complete, byPrefix };
}
