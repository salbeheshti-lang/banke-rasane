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
const LIMIT_BYTES = 100 * 1024 * 1024 * 1024;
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
    await response.body?.cancel().catch(() => {});
    throw new Error('B2 object verification failed (' + response.status + ')');
  }
  const contentRange = response.headers.get('content-range') || '';
  const rangeMatch = contentRange.match(/\\/(\\d+)$/);
  const size = rangeMatch ? Number(rangeMatch[1]) : Number(response.headers.get('content-length') || 0);
  const result = {
    size,
    mime: response.headers.get('content-type') || 'application/octet-stream',
    checksum: response.headers.get('x-amz-meta-sha256') || '',
  };
  await response.body?.cancel().catch(() => {});
  return result;
}

async function signHeaderRequest(method: string, key: string, cfg: Awaited<ReturnType<typeof getB2Config>>): Promise<Record<string, string>> {
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  const timestamp = amzDate(now);
  const uri = '/' + awsEncode(cfg.bucket) + '/' + key.split('/').map(awsEncode).join('/');
  const payload = await sha256('');
  const headers = 'host:' + cfg.endpoint.host + '\n' + 'x-amz-content-sha256:' + payload + '\n' + 'x-amz-date:' + timestamp + '\n';
  const names = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = [method, uri, '', headers, names, payload].join('\n');
  const scope = dateStamp + '/' + cfg.region + '/s3/aws4_request';
  const toSign = ['AWS4-HMAC-SHA256', timestamp, scope, await sha256(canonical)].join('\n');
  const signature = hex(await hmac(await signatureKey(cfg.applicationKey, dateStamp, cfg.region), toSign));
  return { Authorization: 'AWS4-HMAC-SHA256 Credential=' + cfg.keyId + '/' + scope + ', SignedHeaders=' + names + ', Signature=' + signature, 'x-amz-date': timestamp, 'x-amz-content-sha256': payload };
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


export async function verifyB2ObjectSha256(key: string, expectedSize: number, expectedSha256: string): Promise<boolean> {
  const url = await presignB2('GET', key, '', '', 600);
  const response = await fetch(url, { method: 'GET' });
  if (!response.ok || !response.body) return false;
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

export const CENTRAL_MEDIA_LIMIT_BYTES = LIMIT_BYTES;
export const CENTRAL_MEDIA_CATEGORIES = CATEGORIES;
export const CENTRAL_MEDIA_MAX_BYTES = MAX_BYTES;
export const CENTRAL_MEDIA_MIME_EXTENSIONS = MIME_EXTENSIONS;
