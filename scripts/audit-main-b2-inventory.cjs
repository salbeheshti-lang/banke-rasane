'use strict';

const { createHash, createHmac } = require('node:crypto');

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}
function hmac(key, value) {
  return createHmac('sha256', key).update(value).digest();
}
function awsEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function canonicalQuery(entries) {
  return entries.map(([key, value]) => [awsEncode(key), awsEncode(value)])
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
    .map(([key, value]) => key + '=' + value).join('&');
}
function decodeXml(value) {
  return String(value || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
function xmlText(xml, tag) {
  const open = '<' + tag + '>';
  const close = '</' + tag + '>';
  const start = String(xml).indexOf(open);
  if (start < 0) return '';
  const end = String(xml).indexOf(close, start + open.length);
  return end < 0 ? '' : decodeXml(String(xml).slice(start + open.length, end).trim());
}
function parseVersionListing(xml) {
  const versions = [...String(xml).matchAll(/<Version>([\s\S]*?)<\/Version>/g)].map(match => {
    const item = match[1];
    return {
      key: xmlText(item, 'Key'),
      size: Number(xmlText(item, 'Size') || 0),
      isLatest: xmlText(item, 'IsLatest') === 'true',
      versionId: xmlText(item, 'VersionId'),
    };
  });
  const deleteMarkers = [...String(xml).matchAll(/<DeleteMarker>([\s\S]*?)<\/DeleteMarker>/g)].map(match => ({
    key: xmlText(match[1], 'Key'),
    isLatest: xmlText(match[1], 'IsLatest') === 'true',
  }));
  return {
    versions,
    deleteMarkers,
    isTruncated: xmlText(xml, 'IsTruncated') === 'true',
    nextKeyMarker: xmlText(xml, 'NextKeyMarker'),
    nextVersionIdMarker: xmlText(xml, 'NextVersionIdMarker'),
  };
}
function summarizeVersionPages(pages) {
  const keyCounts = new Map();
  const currentByPrefix = {};
  const summary = {
    totalVersions: 0,
    currentVersions: 0,
    noncurrentVersions: 0,
    deleteMarkers: 0,
    currentBytes: 0,
    noncurrentBytes: 0,
  };
  for (const page of pages) {
    for (const version of page.versions) {
      if (!version.key || !Number.isSafeInteger(version.size) || version.size < 0) {
        throw new Error('B2 version listing returned an invalid object version');
      }
      summary.totalVersions += 1;
      keyCounts.set(version.key, (keyCounts.get(version.key) || 0) + 1);
      if (version.isLatest) {
        summary.currentVersions += 1;
        summary.currentBytes += version.size;
        const parts = version.key.split('/');
        const prefix = parts.length > 1 ? parts[0] + '/' + parts[1] : '(root)';
        const entry = currentByPrefix[prefix] || { objectCount: 0, totalBytes: 0 };
        entry.objectCount += 1;
        entry.totalBytes += version.size;
        currentByPrefix[prefix] = entry;
      } else {
        summary.noncurrentVersions += 1;
        summary.noncurrentBytes += version.size;
      }
    }
    summary.deleteMarkers += page.deleteMarkers.length;
  }
  summary.keysWithMultipleVersions = [...keyCounts.values()].filter(count => count > 1).length;
  summary.currentByPrefix = currentByPrefix;
  return summary;
}
async function main() {
  const endpoint = new URL(String(process.env.B2_ENDPOINT || ''));
  const bucket = String(process.env.B2_BUCKET || '');
  const region = String(process.env.B2_REGION || '');
  const keyId = String(process.env.B2_KEY_ID || '');
  const applicationKey = String(process.env.B2_APPLICATION_KEY || '');
  if (endpoint.protocol !== 'https:' || endpoint.origin !== 'https://s3.us-east-005.backblazeb2.com' ||
      bucket !== 'bankresaneh-media-prod' || region !== 'us-east-005' || !keyId || !applicationKey) {
    throw new Error('Main B2 read-only audit configuration is incomplete or does not target the approved Main bucket');
  }

  const bucketPath = '/' + awsEncode(bucket);
  async function signedGet(entries) {
    const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const timestamp = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const payloadHash = sha256('');
    const query = canonicalQuery(entries);
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalHeaders = 'host:' + endpoint.host + '\n' +
      'x-amz-content-sha256:' + payloadHash + '\n' +
      'x-amz-date:' + timestamp + '\n';
    const canonicalRequest = ['GET', bucketPath, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const signingScope = dateStamp + '/' + region + '/s3/aws4_request';
    const kDate = hmac(Buffer.from('AWS4' + applicationKey), dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const stringToSign = ['AWS4-HMAC-SHA256', timestamp, signingScope, sha256(canonicalRequest)].join('\n');
    const signature = hmac(kSigning, stringToSign).toString('hex');
    const authorization = 'AWS4-HMAC-SHA256 Credential=' + keyId + '/' + signingScope +
      ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
    const response = await fetch(endpoint.origin + bucketPath + '?' + query, {
      method: 'GET',
      headers: {
        Authorization: authorization,
        'x-amz-date': timestamp,
        'x-amz-content-sha256': payloadHash,
      },
      signal: AbortSignal.timeout(20000),
      cache: 'no-store',
    });
    const body = await response.text();
    if (!response.ok) {
      const code = xmlText(body, 'Code') || 'UNKNOWN';
      throw new Error('B2_READ_ONLY_AUDIT_FAILED_' + response.status + '_' + code);
    }
    return body;
  }

  const versioningXml = await signedGet([['versioning', '']]);
  const versioningStatus = xmlText(versioningXml, 'Status') || 'UnversionedOrUnspecified';
  const pages = [];
  let keyMarker = '';
  let versionIdMarker = '';
  let complete = false;
  for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
    const entries = [['versions', ''], ['max-keys', '1000']];
    if (keyMarker) entries.push(['key-marker', keyMarker]);
    if (versionIdMarker) entries.push(['version-id-marker', versionIdMarker]);
    const xml = await signedGet(entries);
    const page = parseVersionListing(xml);
    pages.push(page);
    if (!page.isTruncated) {
      complete = true;
      break;
    }
    if (!page.nextKeyMarker) throw new Error('B2 version listing is truncated but omitted NextKeyMarker');
    keyMarker = page.nextKeyMarker;
    versionIdMarker = page.nextVersionIdMarker;
  }
  if (!complete) throw new Error('B2 version audit exceeded 100 pages; inventory is incomplete');
  const summary = summarizeVersionPages(pages);
  process.stdout.write(JSON.stringify({
    audit: 'read-only-list-object-versions',
    bucket,
    versioningStatus,
    pagesScanned: pages.length,
    complete,
    ...summary,
  }, null, 2) + '\n');
}

module.exports = { parseVersionListing, summarizeVersionPages };
if (require.main === module) main().catch(error => {
  process.stderr.write(String(error?.message || error) + '\n');
  process.exitCode = 1;
});
