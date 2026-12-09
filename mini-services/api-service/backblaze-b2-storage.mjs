import { createHash, createHmac, randomUUID } from 'node:crypto';

const MAX_BYTES = 100 * 1024 * 1024 * 1024;
const CATEGORIES = ['images', 'videos', 'pdf', 'documents', 'backups', 'temp'];
const MIME_EXTENSIONS = new Map([
  ['image/jpeg','jpg'],['image/png','png'],['image/webp','webp'],['image/gif','gif'],['image/avif','avif'],
  ['video/mp4','mp4'],['video/webm','webm'],['application/pdf','pdf'],
  ['application/msword','doc'],['application/vnd.openxmlformats-officedocument.wordprocessingml.document','docx'],
  ['application/vnd.ms-excel','xls'],['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','xlsx'],
  ['application/vnd.ms-powerpoint','ppt'],['application/vnd.openxmlformats-officedocument.presentationml.presentation','pptx'],
  ['text/plain','txt'],['text/csv','csv'],['application/zip','zip'],['application/x-sqlite3','sqlite'],
  ['application/vnd.sqlite3','sqlite'],['application/octet-stream','bin'],
]);
const CATEGORY_MAX = { images:50*1024*1024, videos:200*1024*1024, pdf:100*1024*1024, documents:200*1024*1024, backups:10*1024*1024*1024, temp:200*1024*1024 };

function sha256(value) { return createHash('sha256').update(value).digest('hex'); }
function hmac(key, value, encoding) { return createHmac('sha256', key).update(value).digest(encoding); }
function awsEncode(value) { return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()); }
function amzDate(date) { return date.toISOString().replace(/[:-]|\.\d{3}/g, ''); }
function signingKey(secret, date, region) {
  const dateKey = hmac('AWS4' + secret, date);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, 's3');
  return hmac(serviceKey, 'aws4_request');
}

export function createBackblazeB2Storage(config = {}) {
  const endpoint = String(config.endpoint || process.env.B2_ENDPOINT || '').replace(/\/$/, '');
  const bucket = String(config.bucket || process.env.B2_BUCKET || '');
  const region = String(config.region || process.env.B2_REGION || '');
  const keyId = String(config.keyId || process.env.B2_KEY_ID || '');
  const applicationKey = String(config.applicationKey || process.env.B2_APPLICATION_KEY || '');
  const limitBytes = Number(config.limitBytes) > 0 ? Number(config.limitBytes) : MAX_BYTES;

  function assertConfigured() {
    if (!endpoint || !bucket || !region || !keyId || !applicationKey) {
      throw new Error('Backblaze B2 is selected but B2_ENDPOINT, B2_BUCKET, B2_REGION, B2_KEY_ID and B2_APPLICATION_KEY are not all configured');
    }
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'https:' || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error('B2_ENDPOINT must be an HTTPS origin without a path, query or fragment');
    }
  }

  async function request(method, key = '', { query = '', headers = {}, body, payloadHash } = {}) {
    assertConfigured();
    const url = new URL(endpoint);
    const canonicalUri = '/' + awsEncode(bucket) + (key ? '/' + key.split('/').map(awsEncode).join('/') : '');
    const date = new Date();
    const dateStamp = date.toISOString().slice(0,10).replace(/-/g,'');
    const timestamp = amzDate(date);
    const bodyHash = payloadHash || (body == null ? sha256('') : sha256(body));
    const signedHeaders = { host: url.host, 'x-amz-content-sha256': bodyHash, 'x-amz-date': timestamp, ...headers };
    const names = Object.keys(signedHeaders).map(k => k.toLowerCase()).sort();
    const canonicalHeaders = names.map(name => name + ':' + String(signedHeaders[Object.keys(signedHeaders).find(k => k.toLowerCase() === name)]).trim().replace(/\s+/g,' ') + '\n').join('');
    const canonicalQuery = query.split('&').filter(Boolean).map(part => {
      const [k,v=''] = part.split('=');
      return [decodeURIComponent(k), decodeURIComponent(v)].map(awsEncode).join('=');
    }).sort().join('&');
    const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, names.join(';'), bodyHash].join('\n');
    const scope = dateStamp + '/' + region + '/s3/aws4_request';
    const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, sha256(canonicalRequest)].join('\n');
    const signature = hmac(signingKey(applicationKey, dateStamp, region), stringToSign, 'hex');
    const authorization = 'AWS4-HMAC-SHA256 Credential=' + keyId + '/' + scope + ', SignedHeaders=' + names.join(';') + ', Signature=' + signature;
    const finalHeaders = new Headers(headers);
    finalHeaders.set('x-amz-content-sha256', bodyHash);
    finalHeaders.set('x-amz-date', timestamp);
    finalHeaders.set('Authorization', authorization);
    const response = await fetch(endpoint + canonicalUri + (canonicalQuery ? '?' + canonicalQuery : ''), { method, headers: finalHeaders, body: body == null ? undefined : body });
    if (!response.ok) {
      const detail = (await response.text()).slice(0,500);
      const error = new Error('Backblaze B2 S3 request failed (' + response.status + '): ' + detail);
      error.status = response.status;
      throw error;
    }
    return response;
  }

  async function listAll() {
    const objects = [];
    let token = '';
    do {
      const query = 'list-type=2&prefix=media%2F' + (token ? '&continuation-token=' + encodeURIComponent(token) : '');
      const response = await request('GET', '', { query });
      const xml = await response.text();
      const blocks = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)];
      for (const match of blocks) {
        const part = match[1];
        const get = tag => part.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'))?.[1] || '';
        const key = get('Key').replace(/&amp;/g,'&');
        objects.push({ key, size: Number(get('Size')), lastModified: get('LastModified'), etag: get('ETag').replace(/"/g,'') });
      }
      token = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] || '';
    } while (token);
    return objects;
  }

  function infoFromKey(object, metadata = {}) {
    const name = object.key.split('/').pop();
    const match = name.match(/^([0-9a-f-]{36})\.([a-z0-9]+)$/i);
    if (!match) return null;
    const category = metadata.category || object.key.split('/')[1] || '';
    const mime = metadata.mime || [...MIME_EXTENSIONS].find(([, ext]) => ext === match[2])?.[0] || 'application/octet-stream';
    return { id: match[1], category, mime, size: object.size, fileName: name, key: object.key, sha256: metadata.sha256 || '' };
  }

  async function locate(id) {
    if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
    const objects = await listAll();
    const object = objects.find(item => item.key.endsWith('/' + id + '.' + item.key.split('.').pop()));
    if (object && !new RegExp('^media/[^/]+/' + id.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\const object = objects.find(item => item.key.startsWith('media/' + id + '.'));') + '\\\\.[a-z0-9]+
    if (!object) return null;
    const head = await request('HEAD', object.key);
    return infoFromKey(object, {
      category: head.headers.get('x-amz-meta-category') || '',
      mime: head.headers.get('content-type') || '',
      sha256: head.headers.get('x-amz-meta-sha256') || '',
    });
  }

  async function stats() {
    const objects = await listAll();
    const byCategory = Object.fromEntries(CATEGORIES.map(category => [category, 0]));
    let usedBytes = 0;
    for (const object of objects) {
      usedBytes += object.size;
      const category = object.key.split('/')[1];
      if (byCategory[category] !== undefined) byCategory[category] += object.size;
    }
    return { usedBytes, limitBytes, availableBytes: Math.max(0, limitBytes - usedBytes), byCategory };
  }

  async function init() {
    assertConfigured();
    await request('GET', '', { query: 'list-type=2&max-keys=1' });
    return { root: 'b2://' + bucket, limitBytes };
  }

  async function store(category, input, mimeType) {
    if (!CATEGORIES.includes(category) || category === 'temp') return { ok:false, status:400, error:'Invalid media category' };
    const mime = String(mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const extension = MIME_EXTENSIONS.get(mime);
    if (!extension) return { ok:false, status:415, error:'Unsupported media type' };
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
    if (!bytes.length) return { ok:false, status:400, error:'Empty media file' };
    if (bytes.length > CATEGORY_MAX[category]) return { ok:false, status:413, error:'File exceeds the per-category size limit' };
    const usage = await stats();
    if (usage.usedBytes + bytes.length > limitBytes) return { ok:false, status:413, error:'The 100 GiB media storage quota has been reached', usage };
    const id = randomUUID();
    const fileName = id + '.' + extension;
    const key = 'media/' + category + '/' + fileName;
    const digest = sha256(bytes);
    await request('PUT', key, { body:bytes, headers:{'content-type':mime,'x-amz-meta-category':category,'x-amz-meta-sha256':digest} });
    const next = await stats();
    return { ok:true, id, category, mime, size:bytes.length, sha256:digest, url:'/api/media/' + id, fileName, usedBytes:next.usedBytes, limitBytes, availableBytes:next.availableBytes };
  }

  async function getInfo(id) { return locate(id); }
  async function get(id) {
    const info = await locate(id);
    if (!info) return null;
    const response = await request('GET', info.key);
    const bytes = Buffer.from(await response.arrayBuffer());
    return { id:info.id, category:info.category, mime:info.mime, size:bytes.length, fileName:info.fileName, bytes };
  }
  async function readRange(id, start, end) {
    const info = await locate(id);
    if (!info) return null;
    const response = await request('GET', info.key, { headers:{ range:'bytes=' + start + '-' + end } });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { ...info, start, end:start + bytes.length - 1, bytes };
  }
  async function manifest() {
    const objects = await listAll();
    const entries = [];
    for (const object of objects) {
      const info = infoFromKey(object, {});
      if (!info) continue;
      const head = await request('HEAD', object.key);
      entries.push({ id:info.id, fileName:info.fileName, category:head.headers.get('x-amz-meta-category') || info.category, mime:head.headers.get('content-type') || info.mime, size:info.size, sha256:head.headers.get('x-amz-meta-sha256') || '', modifiedAt:object.lastModified ? Date.parse(object.lastModified) : 0 });
    }
    return entries.sort((a,b) => a.category.localeCompare(b.category) || a.id.localeCompare(b.id));
  }
  async function remove(id) {
    const info = await locate(id);
    if (!info) return false;
    await request('DELETE', info.key);
    return true;
  }
  return { root:'b2://' + bucket, limitBytes, init, stats, store, get, getInfo, readRange, manifest, remove };
}
, 'i').test(object.key)) return null;
    if (!object) return null;
    const head = await request('HEAD', object.key);
    return infoFromKey(object, {
      category: head.headers.get('x-amz-meta-category') || '',
      mime: head.headers.get('content-type') || '',
      sha256: head.headers.get('x-amz-meta-sha256') || '',
    });
  }

  async function stats() {
    const objects = await listAll();
    const byCategory = Object.fromEntries(CATEGORIES.map(category => [category, 0]));
    let usedBytes = 0;
    for (const object of objects) {
      usedBytes += object.size;
      const category = object.key.split('/')[1];
      if (byCategory[category] !== undefined) byCategory[category] += object.size;
    }
    return { usedBytes, limitBytes, availableBytes: Math.max(0, limitBytes - usedBytes), byCategory };
  }

  async function init() {
    assertConfigured();
    await request('GET', '', { query: 'list-type=2&max-keys=1' });
    return { root: 'b2://' + bucket, limitBytes };
  }

  async function store(category, input, mimeType) {
    if (!CATEGORIES.includes(category) || category === 'temp') return { ok:false, status:400, error:'Invalid media category' };
    const mime = String(mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const extension = MIME_EXTENSIONS.get(mime);
    if (!extension) return { ok:false, status:415, error:'Unsupported media type' };
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
    if (!bytes.length) return { ok:false, status:400, error:'Empty media file' };
    if (bytes.length > CATEGORY_MAX[category]) return { ok:false, status:413, error:'File exceeds the per-category size limit' };
    const usage = await stats();
    if (usage.usedBytes + bytes.length > limitBytes) return { ok:false, status:413, error:'The 100 GiB media storage quota has been reached', usage };
    const id = randomUUID();
    const fileName = id + '.' + extension;
    const key = 'media/' + category + '/' + fileName;
    const digest = sha256(bytes);
    await request('PUT', key, { body:bytes, headers:{'content-type':mime,'x-amz-meta-category':category,'x-amz-meta-sha256':digest} });
    const next = await stats();
    return { ok:true, id, category, mime, size:bytes.length, sha256:digest, url:'/api/media/' + id, fileName, usedBytes:next.usedBytes, limitBytes, availableBytes:next.availableBytes };
  }

  async function getInfo(id) { return locate(id); }
  async function get(id) {
    const info = await locate(id);
    if (!info) return null;
    const response = await request('GET', info.key);
    const bytes = Buffer.from(await response.arrayBuffer());
    return { id:info.id, category:info.category, mime:info.mime, size:bytes.length, fileName:info.fileName, bytes };
  }
  async function readRange(id, start, end) {
    const info = await locate(id);
    if (!info) return null;
    const response = await request('GET', info.key, { headers:{ range:'bytes=' + start + '-' + end } });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { ...info, start, end:start + bytes.length - 1, bytes };
  }
  async function manifest() {
    const objects = await listAll();
    const entries = [];
    for (const object of objects) {
      const info = infoFromKey(object, {});
      if (!info) continue;
      const head = await request('HEAD', object.key);
      entries.push({ id:info.id, fileName:info.fileName, category:head.headers.get('x-amz-meta-category') || info.category, mime:head.headers.get('content-type') || info.mime, size:info.size, sha256:head.headers.get('x-amz-meta-sha256') || '', modifiedAt:object.lastModified ? Date.parse(object.lastModified) : 0 });
    }
    return entries.sort((a,b) => a.category.localeCompare(b.category) || a.id.localeCompare(b.id));
  }
  async function remove(id) {
    const info = await locate(id);
    if (!info) return false;
    await request('DELETE', info.key);
    return true;
  }
  return { root:'b2://' + bucket, limitBytes, init, stats, store, get, getInfo, readRange, manifest, remove };
}
