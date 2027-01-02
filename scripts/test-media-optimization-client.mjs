import assert from 'node:assert/strict';
import sharp from 'sharp';
import { optimizeCentralMediaFile } from '../src/lib/media-optimization-client.ts';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/lib/media-optimization-client.ts', import.meta.url), 'utf8');
const api = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
assert.ok(source.includes("new CompressionStream('deflate')") && source.includes("new DecompressionStream('deflate')"));
assert.ok(source.includes('outputWidth !== width || outputHeight !== height'));
assert.ok(source.includes("'-crf', '19'") && source.includes("'-fps_mode', 'passthrough'"));
const probeStart = source.indexOf('async function probeVideo');
const probeEnd = source.indexOf('async function measureVideoSsim', probeStart);
const probeSource = source.slice(probeStart, probeEnd);
assert.ok(probeSource.includes("'-xerror'") && probeSource.includes("'-map', '0:a?'") && probeSource.includes("'-af', 'ashowinfo'"),
  'video and optional audio must be fully decoded together in one validation pass');
assert.ok(!source.includes('verifyAudioDecode'), 'separate audio-only passes must not add avoidable processing time');
assert.ok(source.includes('MAX_VIDEO_INPUT_BYTES = 200 * 1024 * 1024'));
assert.ok(source.includes('MAX_VIDEO_DURATION_SECONDS = 60') && source.includes('sourceMeta.duration > MAX_VIDEO_DURATION_SECONDS'), 'video uploads must enforce the sixty-second maximum');
assert.ok(source.includes('// When the manager switch is OFF, preserve the existing upload path exactly:') && source.indexOf('if (!enabled) return file;') < source.indexOf('readVideoMetadata(file)'), 'disabled compression must return the original file before metadata parsing or compression-only limits');
assert.ok(api.includes('optimizeCentralMediaFile(file, optimization?.enabled === true)'));
const png = await sharp({ create: { width: 321, height: 197, channels: 3, background: { r: 25, g: 120, b: 170 } } }).png({ compressionLevel: 1 }).toBuffer();
const file = new File([png], 'source.png', { type: 'image/png' });
const optimized = await optimizeCentralMediaFile(file, true);
const [a,b] = await Promise.all([sharp(png).metadata(), sharp(Buffer.from(await optimized.arrayBuffer())).metadata()]);
assert.equal(a.width,b.width); assert.equal(a.height,b.height);
assert.deepEqual(await sharp(png).raw().toBuffer(), await sharp(Buffer.from(await optimized.arrayBuffer())).raw().toBuffer());
const jpeg = await sharp({ create: { width: 200, height: 100, channels: 3, background: 'orange' } }).jpeg().toBuffer();
const jpegFile = new File([jpeg], 'source.jpg', { type: 'image/jpeg' });
const unchanged = await optimizeCentralMediaFile(jpegFile, true);
assert.deepEqual(Buffer.from(await unchanged.arrayBuffer()), jpeg, 'without browser canvas APIs the original accepted image must still upload');

const orientedJpeg = await sharp({ create: { width: 200, height: 100, channels: 3, background: 'orange' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
const orientedFile = new File([orientedJpeg], 'oriented.jpg', { type: 'image/jpeg' });
assert.equal(await optimizeCentralMediaFile(orientedFile, true), orientedFile, 'JPEG EXIF rotation must be preserved rather than swapping stored dimensions');

const originalCreateImageBitmap = globalThis.createImageBitmap;
const originalOffscreenCanvas = globalThis.OffscreenCanvas;
let encodedBytes = 48;
let canvasDimensions = null;
class FakeOffscreenCanvas {
  constructor(width, height) { this.width = width; this.height = height; canvasDimensions = { width, height }; }
  getContext() { return { drawImage() {} }; }
  async convertToBlob({ type }) { return new Blob([new Uint8Array(encodedBytes)], { type }); }
}
try {
  globalThis.createImageBitmap = async () => ({ width: 200, height: 100, close() {} });
  globalThis.OffscreenCanvas = FakeOffscreenCanvas;
  const webp = await optimizeCentralMediaFile(jpegFile, true);
  assert.equal(webp.type, 'image/webp', 'static JPEG should be optimized to WebP when the browser encoder is available');
  assert.ok(webp.size < jpegFile.size, 'WebP output must be smaller before replacing the source');
  assert.deepEqual(canvasDimensions, { width: 200, height: 100 }, 'canvas must use the exact decoded source dimensions without resizing');

  encodedBytes = jpegFile.size + 10;
  const noSavings = await optimizeCentralMediaFile(jpegFile, true);
  assert.equal(noSavings, jpegFile, 'when no smaller result is available, retain the accepted source rather than reject the upload');
} finally {
  if (originalCreateImageBitmap === undefined) delete globalThis.createImageBitmap;
  else globalThis.createImageBitmap = originalCreateImageBitmap;
  if (originalOffscreenCanvas === undefined) delete globalThis.OffscreenCanvas;
  else globalThis.OffscreenCanvas = originalOffscreenCanvas;
}
assert.equal(await optimizeCentralMediaFile(file, false), file);
const videoWhenDisabled = new File([new Uint8Array([0, 0, 0, 0])], 'long-video.mp4', { type: 'video/mp4' });
assert.equal(await optimizeCentralMediaFile(videoWhenDisabled, false), videoWhenDisabled,
  'disabled compression must preserve even videos without requiring browser metadata APIs');

const logoRoute = await readFile(new URL('../src/app/api/central/v1/settings/logo/route.ts', import.meta.url), 'utf8');
assert.ok(logoRoute.includes('function validWebp') && logoRoute.includes("const mime = png ? 'image/png' : jpeg ? 'image/jpeg' : 'image/webp'"), 'report logo endpoint must accept optimized WebP output');
process.stdout.write('PASS: PNG pixel integrity/dimensions, static JPEG-to-WebP optimization, no-savings fallback and disabled behavior.\\n');
