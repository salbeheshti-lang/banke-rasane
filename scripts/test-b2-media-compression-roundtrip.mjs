import { createHash, createHmac, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import ffmpegPath from 'ffmpeg-static';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const endpoint = new URL('https://s3.us-east-005.backblazeb2.com');
const region = 'us-east-005';
const bucket = 'bankresaneh-media-compression-preview';
const keyId = String(process.env.B2_PREVIEW_KEY_ID || '').trim();
const applicationKey = String(process.env.B2_PREVIEW_APPLICATION_KEY || '').trim();

if (!keyId || !applicationKey) {
  throw new Error('Isolated B2 preview credentials are missing; no upload was attempted.');
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const hmac = (key, value, encoding) => createHmac('sha256', key).update(value).digest(encoding);
const awsEncode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const canonicalQuery = entries => entries
  .map(([key, value]) => [awsEncode(key), awsEncode(value)])
  .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
  .map(([key, value]) => key + '=' + value).join('&');
const amzDate = date => date.toISOString().replace(/[:-]|\.\d{3}/g, '');

function signingKey(dateStamp) {
  const dateKey = hmac(Buffer.from('AWS4' + applicationKey), dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, 's3');
  return hmac(serviceKey, 'aws4_request');
}

function presignedUrl(method, key, mime = '', checksum = '', expires = 300) {
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  const timestamp = amzDate(now);
  const scope = dateStamp + '/' + region + '/s3/aws4_request';
  const uri = '/' + awsEncode(bucket) + '/' + key.split('/').map(awsEncode).join('/');
  const signedHeaders = method === 'PUT' ? 'content-type;host;x-amz-meta-sha256' : 'host';
  const entries = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', keyId + '/' + scope],
    ['X-Amz-Date', timestamp],
    ['X-Amz-Expires', String(expires)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  let headers = 'host:' + endpoint.host + '\n';
  if (method === 'PUT') {
    headers = 'content-type:' + mime + '\n' +
      'host:' + endpoint.host + '\n' +
      'x-amz-meta-sha256:' + checksum + '\n';
  }
  const query = canonicalQuery(entries);
  const canonicalRequest = [method, uri, query, headers, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, sha256(canonicalRequest)].join('\n');
  const signature = hmac(signingKey(dateStamp), stringToSign, 'hex');
  return endpoint.origin + uri + '?' + query + '&X-Amz-Signature=' + signature;
}

async function deleteObject(key) {
  const uri = '/' + awsEncode(bucket) + '/' + key.split('/').map(awsEncode).join('/');
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  const timestamp = amzDate(now);
  const payloadHash = sha256('');
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const headers = 'host:' + endpoint.host + '\n' +
    'x-amz-content-sha256:' + payloadHash + '\n' +
    'x-amz-date:' + timestamp + '\n';
  const canonicalRequest = ['DELETE', uri, '', headers, signedHeaders, payloadHash].join('\n');
  const scope = dateStamp + '/' + region + '/s3/aws4_request';
  const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, sha256(canonicalRequest)].join('\n');
  const signature = hmac(signingKey(dateStamp), stringToSign, 'hex');
  const authorization = 'AWS4-HMAC-SHA256 Credential=' + keyId + '/' + scope +
    ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
  const response = await fetch(endpoint.origin + uri, {
    method: 'DELETE',
    headers: {
      Authorization: authorization,
      'x-amz-date': timestamp,
      'x-amz-content-sha256': payloadHash,
    },
  });
  if (!response.ok && response.status !== 404) {
    throw new Error('Isolated B2 cleanup failed with HTTP ' + response.status + '.');
  }
}

async function verifyRoundTrip(key, bytes, mime) {
  const checksum = sha256(bytes);
  const put = await fetch(presignedUrl('PUT', key, mime, checksum), {
    method: 'PUT',
    headers: { 'Content-Type': mime, 'x-amz-meta-sha256': checksum },
    body: bytes,
  });
  if (!put.ok) throw new Error('Isolated B2 upload failed with HTTP ' + put.status + '.');
  const get = await fetch(presignedUrl('GET', key));
  if (!get.ok) throw new Error('Isolated B2 read failed with HTTP ' + get.status + '.');
  const stored = Buffer.from(await get.arrayBuffer());
  const storedChecksum = (get.headers.get('x-amz-meta-sha256') || '').toLowerCase();
  const storedMime = (get.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (stored.length !== bytes.length || sha256(stored) !== checksum ||
      storedChecksum !== checksum || storedMime !== mime) {
    throw new Error('Isolated B2 read-back size, SHA-256, metadata or MIME did not match.');
  }
  return { size: stored.length, sha256: checksum };
}

const prefix = 'compression-acceptance/' + randomUUID();
const objects = [];
const tempDir = mkdtempSync(join(tmpdir(), 'bankresaneh-b2-compression-'));
const runFfmpeg = args => {
  const result = spawnSync(ffmpegPath, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Synthetic video fixture failed: ' + (result.stderr || result.stdout || 'unknown FFmpeg error'));
};
try {
  if (!ffmpegPath) throw new Error('ffmpeg-static binary is unavailable; video B2 acceptance test cannot run.');
  const svg = Buffer.from('<svg width="640" height="640" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"><stop stop-color="#073F3B"/><stop offset="1" stop-color="#38A9B1"/></linearGradient><pattern id="p" width="31" height="31" patternUnits="userSpaceOnUse"><circle cx="9" cy="12" r="7" fill="#D38EAF" opacity=".8"/><path d="M0 30L30 0" stroke="#fff" opacity=".35"/></pattern></defs><rect width="640" height="640" fill="url(#g)"/><rect width="640" height="640" fill="url(#p)"/><text x="30" y="340" font-size="54" fill="white">BankResaneh B2 test</text></svg>');
  const originalPng = await sharp(svg).png({ compressionLevel: 0 }).toBuffer();
  const optimizedWebp = await sharp(originalPng).webp({ quality: 90, effort: 5 }).toBuffer();
  if (optimizedWebp.length >= originalPng.length) {
    throw new Error('Synthetic WebP fixture did not become smaller than its PNG source.');
  }
  const imageKey = prefix + '/optimized.webp';
  objects.push(imageKey);
  const imageResult = await verifyRoundTrip(imageKey, optimizedWebp, 'image/webp');
  const originalImageKey = prefix + '/source.png';
  const originalImageProbe = await fetch(presignedUrl('GET', originalImageKey));
  if (originalImageProbe.status !== 404) {
    await originalImageProbe.body?.cancel().catch(() => {});
    throw new Error('Original PNG unexpectedly exists in the isolated bucket.');
  }
  await originalImageProbe.body?.cancel().catch(() => {});

  const sourceVideo = join(tempDir, 'source.mkv');
  const optimizedVideo = join(tempDir, 'optimized.mp4');
  runFfmpeg([
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=2',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'ffv1', '-level', '3', '-pix_fmt', 'yuv420p',
    '-c:a', 'pcm_s16le', sourceVideo,
  ]);
  runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y', '-i', sourceVideo,
    '-map', '0:v:0', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19',
    '-fps_mode', 'passthrough', '-c:a', 'aac', '-b:a', '160k',
    '-movflags', '+faststart', optimizedVideo,
  ]);
  const sourceVideoBytes = statSync(sourceVideo).size;
  const optimizedMp4 = readFileSync(optimizedVideo);
  if (optimizedMp4.length >= sourceVideoBytes || optimizedMp4.subarray(4, 8).toString() !== 'ftyp') {
    throw new Error('Synthetic optimized MP4 did not reduce size or has an invalid MP4 signature.');
  }
  const videoKey = prefix + '/optimized.mp4';
  objects.push(videoKey);
  const videoResult = await verifyRoundTrip(videoKey, optimizedMp4, 'video/mp4');
  const originalVideoKey = prefix + '/source.mkv';
  const originalVideoProbe = await fetch(presignedUrl('GET', originalVideoKey));
  if (originalVideoProbe.status !== 404) {
    await originalVideoProbe.body?.cancel().catch(() => {});
    throw new Error('Original MKV unexpectedly exists in the isolated bucket.');
  }
  await originalVideoProbe.body?.cancel().catch(() => {});

  console.log(JSON.stringify({
    status: 'passed',
    bucket,
    image: {
      sourceBytes: originalPng.length,
      optimizedBytes: optimizedWebp.length,
      reductionPercent: Number((100 * (1 - optimizedWebp.length / originalPng.length)).toFixed(2)),
      b2ReadBackBytes: imageResult.size,
      sha256Verified: true,
      originalAbsent: true,
    },
    video: {
      sourceBytes: sourceVideoBytes,
      optimizedBytes: optimizedMp4.length,
      reductionPercent: Number((100 * (1 - optimizedMp4.length / sourceVideoBytes)).toFixed(2)),
      b2ReadBackBytes: videoResult.size,
      sha256Verified: true,
      originalAbsent: true,
    },
    cleanup: 'pending',
  }));
} finally {
  try {
    for (const key of objects.reverse()) {
      await deleteObject(key);
      const probe = await fetch(presignedUrl('GET', key));
      if (probe.status !== 404) {
        await probe.body?.cancel().catch(() => {});
        throw new Error('Isolated B2 test object remained after cleanup.');
      }
    }
    console.log('Isolated B2 acceptance objects were deleted and verified absent.');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
