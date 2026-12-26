import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { optimizeCentralMediaFile } from '../src/lib/media-optimization-client.ts';

const client = await readFile(new URL('../src/lib/media-optimization-client.ts', import.meta.url), 'utf8');
const api = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
const optimizer = await readFile(new URL('../src/lib/media-optimization-client.ts', import.meta.url), 'utf8');
const mediaRoute = await readFile(new URL('../src/app/api/central/v1/media/route.ts', import.meta.url), 'utf8');
const importRoute = await readFile(new URL('../src/app/api/central/v1/media/import-image/route.ts', import.meta.url), 'utf8');
const avatarRoute = await readFile(new URL('../src/app/api/central/v1/profile/avatar/route.ts', import.meta.url), 'utf8');
const logoRoute = await readFile(new URL('../src/app/api/central/v1/settings/logo/route.ts', import.meta.url), 'utf8');
const page = await readFile(new URL('../src/app/page.tsx', import.meta.url), 'utf8');

assert.ok(client.includes('if (!enabled) return file'), 'disabled optimization must preserve the exact existing upload file');
assert.ok(client.includes('function inferImageMime(file: File)') && client.includes("return byExtension[extension] || ''"), 'mobile image uploads with an empty MIME must be recognized by extension');
assert.ok(client.includes('async function optimizeImage(file: File): Promise<File>'), 'image optimizer must be present');
assert.ok(client.includes("inferImageMime(file) !== 'image/png'"), 'only PNG files use the lossless browser optimizer; other formats retain their source bytes');
assert.ok(client.includes("new CompressionStream('deflate')") && client.includes("new DecompressionStream('deflate')"), 'PNG compression must only recompress the lossless DEFLATE stream');
assert.ok(client.includes("makePngChunk('IDAT', recompressed)"), 'PNG IDAT chunk CRC must be rebuilt around the losslessly recompressed stream');
assert.ok(client.includes('verification.byteLength !== decoded.byteLength') && client.includes('verification[i] !== decoded[i]'), 'recompressed PNG scanline bytes must be verified byte-for-byte');
assert.ok(client.includes('outputWidth !== width || outputHeight !== height'), 'PNG pixel dimensions must be checked and preserved exactly');
assert.ok(client.includes('if (totalLength >= source.byteLength) return file'), 'if lossless compression does not reduce bytes, the original file must be returned');
assert.ok(client.includes('Optimization is optional.'), 'decoder, memory or browser API failures must never block original image upload');
assert.ok(!client.includes('canvas.toBlob') && !client.includes('metrics.psnr'), 'image optimization must not use lossy canvas/WebP encoding or PSNR approximation');
assert.ok(client.includes("'-crf', '19'"), 'video compression must use quality-based H.264 encoding');
assert.ok(client.includes("'-fps_mode', 'passthrough'"), 'video encoding must preserve source frame timing');
assert.ok(client.includes("'-map', '0:a?'"), 'video encoding must retain audio when present');
assert.ok(client.includes('outputMeta.width !== sourceMeta.width') && client.includes('outputMeta.height !== sourceMeta.height'), 'video output dimensions must be checked before upload');
assert.ok(client.includes('data.byteLength >= file.size'), 'larger output must be rejected rather than silently storing the original');
assert.ok(api.includes('optimizeCentralMediaFile(file, optimization?.enabled === true)'), 'central media uploads must consult the D1 setting and process before upload');
assert.ok(api.includes("category === 'social-videos' ? file : await api.prepareCentralMediaFile(file)"), 'pre-branded social clips must not be subjected to a second lossy encode');
assert.ok(api.includes("file.name !== 'bankresaneh-social.mp4'") && mediaRoute.includes('bankresaneh-social-v1'), 'social-video bypass must accept only the official branded MP4 output');
assert.ok(mediaRoute.includes('expectedOptimizedMime') && mediaRoute.includes("mime !== expectedOptimizedMime"), 'B2 ingress must still require optimized MP4 for video categories when enabled');
assert.ok(mediaRoute.includes('فایل اصلی ذخیره نشد'), 'failed optimized uploads must fail closed instead of falling back to the original');
assert.ok(mediaRoute.includes('hasOptimizedSignature'), 'multipart uploads must validate WebP/MP4 signatures');
assert.ok(mediaRoute.includes('expectedOptimizedMime') && mediaRoute.includes("['images', 'videos', 'social-videos'].includes(category)"), 'optimization must not block PDFs, documents or backups');
assert.ok(mediaRoute.includes('مسیر بارگذاری مستقیم B2 برای تصویر و ویدئو غیرفعال است'), 'direct B2 upload must be disabled when optimization is enabled');
assert.ok(mediaRoute.indexOf('if (!reservation ||') < mediaRoute.indexOf('deleteB2Object(reservation.object_key)'), 'rejected direct uploads may be deleted only after reservation ownership is verified');
assert.ok(importRoute.includes('prepareOnly') && importRoute.includes('const responseBytes = Uint8Array.from(bytes)'), 'external image imports must be transiently returned unchanged for optional lossless browser optimization');
assert.ok(importRoute.includes('50 * 1024 * 1024') && importRoute.includes("'image/heic'") && importRoute.includes("'image/tiff'") && importRoute.includes("'image/svg+xml'"), 'image imports must accept common source formats up to the existing 50 MiB media ceiling');
assert.ok(avatarRoute.includes('validImageSignature(bytes, mime)'), 'avatar uploads must validate the actual source image format and accept the original fallback');
assert.ok(logoRoute.includes('validWebp') && logoRoute.includes('validPng') && logoRoute.includes('validJpeg'), 'report logo uploads must validate and accept the original PNG/JPEG/WebP fallback');
assert.ok(page.includes('SettingsMediaOptimizationTab') && page.includes('requestImportedImage'), 'manager switch and external image-import optimizer must be connected in the UI');
assert.ok(page.includes('prepareCentralMediaFile(avatarFile)') && page.includes('api.importCentralImageFile(file'), 'avatar and gallery image uploads must use the D1-controlled optimizer');
assert.ok(optimizer.includes('transformPngDeflate') && optimizer.includes('pngCrc32'), 'image optimization must be a lossless PNG stream recompression with valid chunk checksums');
assert.ok(optimizer.includes('ssim < 0.96'), 'video output must pass the SSIM quality floor');
assert.ok(optimizer.includes('setpts=PTS-STARTPTS[ref]') && optimizer.includes('Parsed_showinfo'), 'video quality comparison must align timestamps and count decoded frames');
assert.ok(optimizer.includes('outputProbe.frameCount !== sourceProbe.frameCount'), 'video output must preserve the decoded frame count');
assert.ok(optimizer.includes('outputProbe.hasAudio !== sourceProbe.hasAudio'), 'video output must preserve audio presence');
assert.ok(optimizer.includes('verifyAudioDecode') && optimizer.includes('probeVideo'), 'source and output video streams must be fully decoded and checked');
const pngSource = await sharp({
  create: { width: 512, height: 384, channels: 3, background: { r: 24, g: 112, b: 168 } },
}).png({ compressionLevel: 1 }).toBuffer();
const pngFile = new File([pngSource], 'lossless-test.png', { type: 'image/png' });
const pngOutput = await optimizeCentralMediaFile(pngFile, true);
const pngOutputBytes = Buffer.from(await pngOutput.arrayBuffer());
const sourcePngMeta = await sharp(pngSource).metadata();
const outputPngMeta = await sharp(pngOutputBytes).metadata();
assert.equal(outputPngMeta.width, sourcePngMeta.width, 'lossless PNG compression must preserve pixel width');
assert.equal(outputPngMeta.height, sourcePngMeta.height, 'lossless PNG compression must preserve pixel height');
assert.deepEqual(
  await sharp(pngOutputBytes).raw().toBuffer(),
  await sharp(pngSource).raw().toBuffer(),
  'lossless PNG compression must preserve every decoded pixel byte',
);
assert.ok(pngOutputBytes.length <= pngSource.length, 'PNG optimizer must fall back to the original when no smaller lossless output exists');

const jpegSource = await sharp({
  create: { width: 321, height: 197, channels: 3, background: { r: 180, g: 64, b: 30 } },
}).jpeg({ quality: 88 }).toBuffer();
const jpegFile = new File([jpegSource], 'source.jpg', { type: 'image/jpeg' });
const jpegOutput = await optimizeCentralMediaFile(jpegFile, true);
assert.deepEqual(Buffer.from(await jpegOutput.arrayBuffer()), jpegSource, 'JPEG must be uploaded byte-for-byte unchanged because no safe lossless browser encoder is enabled');

process.stdout.write('PASS: lossless image dimensions, byte integrity and video pipeline contract.\\n');
