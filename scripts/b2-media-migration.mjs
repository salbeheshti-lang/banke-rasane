#!/usr/bin/env node
import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_ENDPOINT = 'https://s3.us-east-005.backblazeb2.com';
const CATEGORIES = new Set(['images','videos','social-videos','pdf','documents','backups']);
const UUID_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([a-z0-9]+)$/i;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const hmac = (key, value, encoding) => createHmac('sha256', key).update(value).digest(encoding);
const awsEncode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const amzDate = date => date.toISOString().replace(/[:-]|\.\d{3}/g, '');

function signingKey(secret, date, region) {
  return hmac(hmac(hmac(hmac('AWS4' + secret, date), region), 's3'), 'aws4_request');
}
function parseArgs(argv) {
  const out = { apply:false, manifest:null, supplementManifests:[] };
  for (let i=0;i<argv.length;i++) {
    const flag = argv[i];
    if (flag === '--apply') out.apply = true;
    else if (flag === '--help') out.help = true;
    else if (flag === '--manifest' || flag === '--supplement-manifest') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(flag + ' requires a value');
      i += 1;
      if (flag === '--manifest') out.manifest = value;
      else out.supplementManifests.push(value);
    } else throw new Error('Unknown argument: ' + flag);
  }
  return out;
}
function credentials(prefix, bucket, endpoint, region) {
  const keyId = process.env[prefix + '_KEY_ID'] || '';
  const applicationKey = process.env[prefix + '_APPLICATION_KEY'] || '';
  if (!bucket || !keyId || !applicationKey) throw new Error(prefix + ' bucket/key credentials are incomplete');
  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'https:' || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('B2 endpoint must be an HTTPS origin without path/query/fragment');
  }
  return { bucket, endpoint:endpoint.replace(/\/$/,''), region, keyId, applicationKey };
}
function signedRequest(config, method, key, options = {}) {
  const url = new URL(config.endpoint);
  const canonicalUri = '/' + awsEncode(config.bucket) + (key ? '/' + key.split('/').map(awsEncode).join('/') : '');
  const date = new Date();
  const dateStamp = date.toISOString().slice(0,10).replace(/-/g,'');
  const timestamp = amzDate(date);
  const body = options.body;
  const bodyHash = body == null ? sha256('') : sha256(body);
  const headers = new Map(Object.entries(options.headers || {}).map(([k,v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g,' ')]));
  headers.set('host', url.host);
  headers.set('x-amz-content-sha256', bodyHash);
  headers.set('x-amz-date', timestamp);
  const names = [...headers.keys()].sort();
  const canonicalHeaders = names.map(name => name + ':' + headers.get(name) + '\n').join('');
  const query = [...(options.query || new URLSearchParams()).entries()]
    .map(([k,v]) => [awsEncode(k),awsEncode(v)])
    .sort((a,b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
    .map(([k,v]) => k + '=' + v).join('&');
  const canonicalRequest = [method,canonicalUri,query,canonicalHeaders,names.join(';'),bodyHash].join('\n');
  const scope = dateStamp + '/' + config.region + '/s3/aws4_request';
  const stringToSign = ['AWS4-HMAC-SHA256',timestamp,scope,sha256(canonicalRequest)].join('\n');
  const signature = hmac(signingKey(config.applicationKey,dateStamp,config.region),stringToSign,'hex');
  const authorization = 'AWS4-HMAC-SHA256 Credential=' + config.keyId + '/' + scope + ', SignedHeaders=' + names.join(';') + ', Signature=' + signature;
  const requestHeaders = new Headers(options.headers || {});
  requestHeaders.set('x-amz-content-sha256',bodyHash);
  requestHeaders.set('x-amz-date',timestamp);
  requestHeaders.set('Authorization',authorization);
  return fetch(config.endpoint + canonicalUri + (query ? '?' + query : ''), {
    method, headers:requestHeaders, body:body == null ? undefined : body,
  });
}
async function request(config, method, key, options) {
  const response = await signedRequest(config,method,key,options);
  if (response.status === 404) return { exists:false, response };
  if (!response.ok) {
    const detail = (await response.text()).slice(0,300);
    throw new Error(config.bucket + ' ' + method + ' ' + key + ' failed (' + response.status + '): ' + detail);
  }
  return { exists:true, response };
}
async function readObject(config, key) {
  const result = await request(config,'GET',key);
  if (!result.exists) return null;
  const bytes = Buffer.from(await result.response.arrayBuffer());
  return {
    bytes, size:bytes.length, sha256:sha256(bytes),
    mime:result.response.headers.get('content-type') || '',
    metadataSha256:result.response.headers.get('x-amz-meta-sha256') || '',
    category:result.response.headers.get('x-amz-meta-category') || '',
  };
}
async function headObject(config,key) {
  const result = await request(config,'HEAD',key);
  if (!result.exists) return false;
  await result.response.body?.cancel();
  return true;
}
function unwrapRows(parsed) {
  if (Array.isArray(parsed) && parsed.length === 1 && Array.isArray(parsed[0]?.results)) return parsed[0].results;
  if (Array.isArray(parsed) && parsed.every(item => item && typeof item === 'object' && !Array.isArray(item))) return parsed;
  if (Array.isArray(parsed?.results)) return parsed.results;
  throw new Error('Manifest JSON must be an array of media_objects rows or Wrangler D1 JSON results');
}
export function validateManifest(rows) {
  if (!rows.length) throw new Error('Manifest is empty; refusing to run');
  const seen = new Set();
  return rows.map((row,index) => {
    const objectKey = String(row.object_key || '');
    const size = Number(row.size_bytes);
    const digest = String(row.checksum_sha256 || '').toLowerCase();
    const mime = String(row.mime_type || '').trim().toLowerCase();
    const parts = objectKey.split('/');
    const file = parts.at(-1) || '';
    if (parts.length !== 3 || parts[0] !== 'media' || !CATEGORIES.has(parts[1]) || !UUID_FILE.test(file)) {
      throw new Error('Invalid or unsupported object_key at manifest row ' + index + ': ' + objectKey);
    }
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid size_bytes at manifest row ' + index);
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid SHA-256 at manifest row ' + index);
    if (!mime || mime.includes('\n')) throw new Error('Invalid MIME type at manifest row ' + index);
    if (seen.has(objectKey)) throw new Error('Duplicate object_key in manifest: ' + objectKey);
    seen.add(objectKey);
    return { object_key:objectKey,size_bytes:size,checksum_sha256:digest,mime_type:mime,media_type:String(row.media_type || '') };
  });
}
async function verifyActual(config,key,expected,label,options = {}) {
  const actual = await readObject(config,key);
  if (!actual) throw new Error(label + ' object is missing: ' + key);
  if (actual.size !== expected.size_bytes || actual.sha256 !== expected.checksum_sha256) {
    throw new Error(label + ' bytes do not match D1 manifest: ' + key + ' (size ' + actual.size + '/' + expected.size_bytes + ', sha256 ' + actual.sha256 + '/' + expected.checksum_sha256 + ')');
  }
  if (options.checkMetadata) {
    const expectedCategory = key.split('/')[1];
    if (actual.mime !== expected.mime_type || actual.category !== expectedCategory || actual.metadataSha256 !== expected.checksum_sha256) {
      throw new Error(label + ' metadata conflicts with D1 manifest: ' + key);
    }
  }
  return actual;
}
export async function run({manifestPath,supplementManifestPaths=[],apply=false}) {
  if (!manifestPath) throw new Error('Pass --manifest <wrangler-d1-json-file>');
  if (apply && (process.env.B2_MIGRATION_CONFIRM !== 'copy-missing-only' ||
      process.env.B2_MIGRATION_ALLOW_NON_ATOMIC_CREATE !== 'YES')) {
    throw new Error('Apply is gated. Set B2_MIGRATION_CONFIRM=copy-missing-only and B2_MIGRATION_ALLOW_NON_ATOMIC_CREATE=YES only after reviewing the dry-run report.');
  }
  const endpoint = process.env.B2_ENDPOINT || DEFAULT_ENDPOINT;
  const region = process.env.B2_REGION || 'us-east-005';
  const source = credentials('B2_SOURCE',process.env.B2_SOURCE_BUCKET,endpoint,region);
  const destination = credentials('B2_DESTINATION',process.env.B2_DESTINATION_BUCKET,endpoint,region);
  if (source.bucket === destination.bucket) throw new Error('Source and destination buckets must be different');
  const manifestPaths = [manifestPath,...supplementManifestPaths].filter(Boolean);
  if (!manifestPaths.length) throw new Error('At least one manifest file is required');
  const manifestByKey = new Map();
  let deduplicatedManifestEntries = 0;
  for (const file of manifestPaths) {
    const parsed = JSON.parse(await readFile(resolve(file),'utf8'));
    // Duplicates inside one manifest remain invalid. An identical object may,
    // however, be referenced by both Main D1 and an explicitly audited QA
    // supplement; count it once. Any metadata disagreement is a hard stop.
    const rows = validateManifest(unwrapRows(parsed));
    for (const item of rows) {
      const previous = manifestByKey.get(item.object_key);
      if (!previous) {
        manifestByKey.set(item.object_key,item);
        continue;
      }
      const identical = previous.size_bytes === item.size_bytes &&
        previous.checksum_sha256 === item.checksum_sha256 &&
        previous.mime_type === item.mime_type &&
        previous.media_type === item.media_type;
      if (!identical) {
        throw new Error('Conflicting duplicate object_key across manifests; no writes performed: ' + item.object_key);
      }
      deduplicatedManifestEntries += 1;
    }
  }
  const manifest = [...manifestByKey.values()];
  if (!manifest.length) throw new Error('Manifest is empty after merging; refusing to run');
  const plan = [];
  let sourceBytes = 0;
  // Complete preflight before any write: every source is downloaded and hashed,
  // and every existing destination is downloaded and hashed.
  for (const item of manifest) {
    const sourceObject = await verifyActual(source,item.object_key,item,'Source');
    sourceBytes += sourceObject.size;
    const destExists = await headObject(destination,item.object_key);
    if (!destExists) {
      plan.push({ key:item.object_key,status:'would-copy',size:item.size_bytes });
      continue;
    }
    const destObject = await verifyActual(destination,item.object_key,item,'Destination',{checkMetadata:true});
    if (destObject.sha256 !== item.checksum_sha256 || destObject.size !== item.size_bytes) {
      throw new Error('Destination conflict; no writes performed: ' + item.object_key);
    }
    plan.push({ key:item.object_key,status:'already-identical',size:item.size_bytes });
  }
  const missing = plan.filter(item => item.status === 'would-copy');
  const report = { mode:apply?'apply':'dry-run',sourceBucket:source.bucket,destinationBucket:destination.bucket,objects:manifest.length,deduplicatedManifestEntries,sourceBytes,alreadyIdentical:plan.length-missing.length,wouldCopy:missing.length,copied:0,verified:0,plan };
  if (!apply) return report;
  // No cross-process atomic conditional PUT is assumed for B2. Keep this
  // migration serial and require the explicit non-atomic-create acknowledgement.
  for (const item of missing) {
    const expected = manifest.find(entry => entry.object_key === item.key);
    if (await headObject(destination,item.key)) {
      await verifyActual(destination,item.key,expected,'Destination',{checkMetadata:true});
      throw new Error('Destination appeared after preflight; stopped before upload: ' + item.key);
    }
    const sourceObject = await verifyActual(source,item.key,expected,'Source recheck');
    const put = await request(destination,'PUT',item.key,{
      body:sourceObject.bytes,
      headers:{
        'content-type':expected.mime_type,
        'x-amz-meta-sha256':expected.checksum_sha256,
        'x-amz-meta-category':item.key.split('/')[1],
      },
    });
    if (!put.exists) throw new Error('Unexpected missing response while uploading: ' + item.key);
    await verifyActual(destination,item.key,expected,'Destination post-upload',{checkMetadata:true});
    report.copied += 1;
    report.verified += 1;
  }
  return report;
}
export { readObject, headObject, request as b2Request };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write('Usage: node scripts/b2-media-migration.mjs --manifest <file> [--apply]\\nDefault is read-only dry-run. Apply requires two explicit environment confirmations.\\n');
  } else {
    try {
      const report = await run({manifestPath:args.manifest,supplementManifestPaths:args.supplementManifests,apply:args.apply});
      process.stdout.write(JSON.stringify(report,null,2) + '\\n');
    } catch (error) {
      process.stderr.write('[b2-migration] ' + (error?.message || 'Unknown error') + '\\n');
      process.exitCode = 1;
    }
  }
}
