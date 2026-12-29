import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import sharp from 'sharp';
import { chromium } from '@playwright/test';

const root = process.cwd();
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
  const runInBrowser = async (bytes, name, mime) => page.evaluate(async ({ moduleCode, bytes, name, mime }) => {
    const moduleUrl = URL.createObjectURL(new Blob([moduleCode], { type: 'text/javascript' }));
    try {
      const { optimizeCentralMediaFile } = await import(moduleUrl);
      const source = new File([new Uint8Array(bytes)], name, { type: mime });
      const output = await optimizeCentralMediaFile(source, true);
      const bitmap = await createImageBitmap(output);
      const result = {
        type: output.type,
        size: output.size,
        width: bitmap.width,
        height: bitmap.height,
        bytes: Array.from(new Uint8Array(await output.arrayBuffer())),
      };
      bitmap.close();
      return result;
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
  }, { moduleCode, bytes: Array.from(bytes), name, mime });

  const pngResult = await runInBrowser(png, 'fixture.png', 'image/png');
  assert.ok(['image/png', 'image/webp'].includes(pngResult.type), 'PNG may remain lossless PNG or use the smaller WebP fallback');
  assert.equal(pngResult.width, width);
  assert.equal(pngResult.height, height);
  assert.ok(pngResult.size < png.length, 'real Chromium must reduce the low-compression PNG fixture');
  const pngOutput = Buffer.from(pngResult.bytes);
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
  const jpegOutput = Buffer.from(jpegResult.bytes);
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
  assert.deepEqual(Buffer.from(orientedResult.bytes), orientedJpeg, 'EXIF-oriented JPEG bytes must remain unchanged');

  process.stdout.write(
    'PASS: real Chromium image encoding; PNG lossless/WebP fallback quality and dimensions; JPEG-to-WebP size, dimensions and PSNR; EXIF orientation preservation.\n',
  );
} finally {
  await browser.close();
  await rm(bundlePath, { force: true });
}
