import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import sharp from 'sharp';
import { chromium } from '@playwright/test';

const root = process.cwd();
const settingsUi = await readFile(path.join(root, 'src/app/page.tsx'), 'utf8');
assert.ok(
  settingsUi.includes('JPEG، GIF ثابت و AVIF ثابت') &&
    settingsUi.includes('تصاویر متحرک') &&
    settingsUi.includes('ابعاد دقیق تصویر اولیه'),
  'manager-facing media settings must describe the real static-image WebP path, animation passthrough, and exact dimension preservation.',
);
assert.ok(
  !settingsUi.includes('فقط PNG ثابت با DEFLATE بدون افت کیفیت فشرده می‌شود'),
  'the manager settings must not claim that only PNG is optimized after the static-image format expansion.',
);

const bundlePath = path.join(tmpdir(), 'bankresaneh-media-optimizer-browser.mjs');
const build = spawnSync(process.env.BUN_BINARY || 'bun', [
  'build',
  path.join(root, 'src/lib/media-optimization-client.ts'),
  '--target=browser',
  '--format=esm',
  '--external', '@ffmpeg/ffmpeg',
  '--outfile', bundlePath,
], { cwd: root, encoding: 'utf8' });
if (build.status !== 0) throw new Error('Could not bundle the production media optimizer for Chromium:\n' + build.stdout + '\n' + build.stderr);
const moduleCode = await readFile(bundlePath, 'utf8');

const width = 1024;
const height = 768;
const channels = 3;
const raw = Buffer.alloc(width * height * channels);
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const i = (y * width + x) * channels;
    const wave = ((Math.floor(x / 13) * 17 + Math.floor(y / 11) * 29) % 61) - 30;
    raw[i] = Math.max(0, Math.min(255, Math.round(35 + x * 0.13 + wave)));
    raw[i + 1] = Math.max(0, Math.min(255, Math.round(45 + y * 0.16 - wave * 0.55)));
    raw[i + 2] = Math.max(0, Math.min(255, Math.round(95 + (x + y) * 0.055 + wave * 0.35)));
  }
}
const png = await sharp(raw, { raw: { width, height, channels } }).png({ compressionLevel: 1 }).toBuffer();
const jpeg = await sharp(raw, { raw: { width, height, channels } }).jpeg({ quality: 94, chromaSubsampling: '4:4:4' }).toBuffer();
const orientedJpeg = await sharp(raw, { raw: { width, height, channels } }).withMetadata({ orientation: 6 }).jpeg({ quality: 90 }).toBuffer();

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.setContent('<!doctype html><html><body></body></html>');
  const runInBrowser = async (bytes, name, mime) => page.evaluate(async ({ moduleCode, base64, name, mime }) => {
    const moduleUrl = URL.createObjectURL(new Blob([moduleCode], { type: 'text/javascript' }));
    try {
      const { optimizeCentralMediaFile } = await import(moduleUrl);
      const binary = atob(base64);
      const inputBytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) inputBytes[i] = binary.charCodeAt(i);
      const source = new File([inputBytes], name, { type: mime });
      const output = await optimizeCentralMediaFile(source, true);
      const bitmap = await createImageBitmap(output);
      const outputBytes = new Uint8Array(await output.arrayBuffer());
      let outputBinary = '';
      for (let i = 0; i < outputBytes.length; i += 0x8000) {
        outputBinary += String.fromCharCode(...outputBytes.subarray(i, i + 0x8000));
      }
      const result = {
        type: output.type,
        size: output.size,
        width: bitmap.width,
        height: bitmap.height,
        base64: btoa(outputBinary),
      };
      bitmap.close();
      return result;
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
  }, { moduleCode, base64: Buffer.from(bytes).toString('base64'), name, mime });

  const pngResult = await runInBrowser(png, 'fixture.png', 'image/png');
  assert.ok(['image/png', 'image/webp'].includes(pngResult.type), 'PNG may remain lossless PNG or use the smaller WebP fallback');
  assert.equal(pngResult.width, width);
  assert.equal(pngResult.height, height);
  assert.ok(pngResult.size < png.length, 'real Chromium must reduce the low-compression PNG fixture');
  const pngOutput = Buffer.from(pngResult.base64, 'base64');
  const [pngBefore, pngAfter] = await Promise.all([
    sharp(png).removeAlpha().raw().toBuffer(),
    sharp(pngOutput).removeAlpha().raw().toBuffer(),
  ]);
  if (pngResult.type === 'image/png') {
    assert.deepEqual(pngAfter, pngBefore, 'lossless PNG optimization must preserve every decoded pixel');
  } else {
    let squaredError = 0;
    for (let i = 0; i < pngBefore.length; i++) { const delta = pngBefore[i] - pngAfter[i]; squaredError += delta * delta; }
    const mse = squaredError / pngBefore.length;
    const psnr = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
    assert.ok(psnr >= 35, 'PNG-to-WebP fallback must retain at least 35 dB PSNR; got ' + psnr.toFixed(2));
  }

  const jpegResult = await runInBrowser(jpeg, 'fixture.jpg', 'image/jpeg');
  assert.equal(jpegResult.width, width, 'JPEG output width must not change');
  assert.equal(jpegResult.height, height, 'JPEG output height must not change');
  assert.equal(jpegResult.type, 'image/webp', 'real Chromium must exercise the static JPEG-to-WebP path');
  assert.ok(jpegResult.size < jpeg.length, 'WebP output must be smaller than the original JPEG');
  const jpegOutput = Buffer.from(jpegResult.base64, 'base64');
  const [jpegMeta, webpMeta, jpegPixels, webpPixels] = await Promise.all([
    sharp(jpeg).metadata(),
    sharp(jpegOutput).metadata(),
    sharp(jpeg).removeAlpha().raw().toBuffer(),
    sharp(jpegOutput).removeAlpha().raw().toBuffer(),
  ]);
  assert.equal(webpMeta.width, jpegMeta.width);
  assert.equal(webpMeta.height, jpegMeta.height);
  assert.equal(webpPixels.length, jpegPixels.length);
  let squaredError = 0;
  for (let i = 0; i < jpegPixels.length; i++) {
    const delta = jpegPixels[i] - webpPixels[i];
    squaredError += delta * delta;
  }
  const mse = squaredError / jpegPixels.length;
  const psnr = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
  assert.ok(psnr >= 35, 'JPEG-to-WebP visual quality must remain at least 35 dB PSNR; got ' + psnr.toFixed(2));

  const orientedResult = await runInBrowser(orientedJpeg, 'oriented.jpg', 'image/jpeg');
  assert.equal(orientedResult.type, 'image/jpeg', 'non-default EXIF orientation must bypass re-encoding');
  assert.deepEqual(Buffer.from(orientedResult.base64, 'base64'), orientedJpeg, 'EXIF-oriented JPEG bytes must remain unchanged');

  const mainWorkerUrlRaw = String(process.env.BANKRESANEH_MAIN_WORKER_URL || '');
  const mainWorkerUrl = mainWorkerUrlRaw.endsWith('/') ? mainWorkerUrlRaw.slice(0, -1) : mainWorkerUrlRaw;
  const mainMediaId = String(process.env.BANKRESANEH_MAIN_MEDIA_IMAGE_ID || '').trim();
  if (mainWorkerUrl && mainMediaId) {
    const response = await fetch(mainWorkerUrl + '/api/media/' + encodeURIComponent(mainMediaId), { cache: 'no-store' });
    assert.equal(response.status, 200, 'a real existing Main B2 image must be readable for the image optimization test');
    const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    assert.ok(['image/jpeg', 'image/png', 'image/webp', 'image/avif'].includes(mime), 'Main media endpoint must return a supported raster image');
    const original = Buffer.from(await response.arrayBuffer());
    const originalMeta = await sharp(original).metadata();
    assert.ok(originalMeta.width && originalMeta.height, 'Main B2 image must decode and expose real dimensions');
    const actualResult = await runInBrowser(original, 'main-real-image' + (mime === 'image/png' ? '.png' : '.jpg'), mime);
    assert.equal(actualResult.width, originalMeta.width, 'real Main image width must remain unchanged');
    assert.equal(actualResult.height, originalMeta.height, 'real Main image height must remain unchanged');
    const actualOutput = Buffer.from(actualResult.base64, 'base64');
    assert.ok(actualOutput.length <= original.length, 'real Main image optimization must never increase the uploaded file size');
    if (actualResult.type === 'image/webp') {
      const [beforePixels, afterPixels] = await Promise.all([
        sharp(original).removeAlpha().raw().toBuffer(),
        sharp(actualOutput).removeAlpha().raw().toBuffer(),
      ]);
      assert.equal(afterPixels.length, beforePixels.length, 'real Main image output pixel geometry must match');
      let actualSquaredError = 0;
      for (let i = 0; i < beforePixels.length; i++) { const delta = beforePixels[i] - afterPixels[i]; actualSquaredError += delta * delta; }
      const actualMse = actualSquaredError / beforePixels.length;
      const actualPsnr = actualMse === 0 ? Infinity : 10 * Math.log10((255 * 255) / actualMse);
      assert.ok(actualPsnr >= 35, 'real Main image must retain at least 35 dB PSNR; got ' + actualPsnr.toFixed(2));
    } else {
      assert.deepEqual(actualOutput, original, 'when no smaller real-image result is available, the accepted original must remain unchanged');
    }
    process.stdout.write('PASS: real Main B2 image ' + mainMediaId + ' (' + originalMeta.width + 'x' + originalMeta.height + ', ' + original.length + ' -> ' + actualOutput.length + ' bytes).\\n');
  }

  process.stdout.write(
    'PASS: real Chromium image encoding; PNG lossless/WebP fallback quality and dimensions; JPEG-to-WebP size, dimensions and PSNR; EXIF orientation preservation.\n',
  );
} finally {
  await browser.close();
  await rm(bundlePath, { force: true });
}
