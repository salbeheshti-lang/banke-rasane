import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { brandVideoForSocial, transcodeVideoToMp4, VIDEO_TRANSCODE_LIMITS } from './video-transcode.mjs';

test('server transcoder crops portrait source video to fill a landscape 16:9 H.264 MP4 frame without padding', async () => {
  assert.ok(ffmpegPath, 'ffmpeg-static must provide a platform binary');
  const dir = mkdtempSync(join(tmpdir(), 'bankresaneh-transcode-test-'));
  const input = join(dir, 'source.webm');
  try {
    const generated = spawnSync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=240x320:r=24:d=2',
      '-an', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8',
      '-f', 'webm', input,
    ], { encoding: 'utf8', timeout: 60000 });
    assert.equal(generated.status, 0, generated.stderr || 'Could not generate WebM fixture');
    const output = await transcodeVideoToMp4(readFileSync(input), 0.25, 1.75);
    assert.equal(output.subarray(4, 8).toString('ascii'), 'ftyp', 'output must be an MP4 container, not a renamed WebM file');
    assert.ok(output.length > 1000 && output.length <= 8 * 1024 * 1024);
    const outputPath = join(dir, 'edited.mp4');
    writeFileSync(outputPath, output);
    const frame = spawnSync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-i', outputPath,
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
    ], { encoding: 'buffer', timeout: 60000, maxBuffer: 10 * 1024 * 1024 });
    assert.equal(frame.status, 0, frame.stderr?.toString() || 'Could not decode output MP4');
    const dimensions = await sharp(frame.stdout).metadata();
    assert.equal(dimensions.width, 1280);
    assert.equal(dimensions.height, 720, 'prepared social video must be landscape 16:9');
    const pixels = await sharp(frame.stdout).raw().toBuffer();
    const channels = dimensions.channels || 3;
    for (const [x, y] of [[0, 0], [1279, 0], [0, 719], [1279, 719]]) {
      const offset = (y * dimensions.width + x) * channels;
      assert.ok(pixels[offset] > 150 && pixels[offset + 1] < 80 && pixels[offset + 2] < 80,
        'portrait source must fill all four output corners; no black/blurred padding is allowed');
    }

  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('landscape 16:9 source stays landscape when stale 90-degree rotation metadata is present', async () => {
  assert.ok(ffmpegPath, 'ffmpeg-static must provide a platform binary');
  const dir = mkdtempSync(join(tmpdir(), 'bankresaneh-landscape-rotation-test-'));
  const input = join(dir, 'landscape-rotated-metadata.mp4');
  const outputPath = join(dir, 'edited.mp4');
  try {
    const generated = spawnSync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=2',
      '-vf', "drawbox=x=0:y=90:w=320:h=90:color=blue:t=fill",
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-metadata:s:v:0', 'rotate=90', input,
    ], { encoding: 'utf8', timeout: 60000 });
    assert.equal(generated.status, 0, generated.stderr || 'Could not generate landscape fixture');
    const output = await transcodeVideoToMp4(readFileSync(input), 0, 1.5);
    writeFileSync(outputPath, output);
    const frame = spawnSync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-i', outputPath,
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
    ], { encoding: 'buffer', timeout: 60000, maxBuffer: 10 * 1024 * 1024 });
    assert.equal(frame.status, 0, frame.stderr?.toString() || 'Could not decode landscape output');
    const { data, info } = await sharp(frame.stdout).raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, 1280);
    assert.equal(info.height, 720);
    const sample = (x, y) => {
      const offset = (y * info.width + x) * info.channels;
      return [data[offset], data[offset + 1], data[offset + 2]];
    };
    const top = sample(640, 100);
    const bottom = sample(640, 620);
    assert.ok(top[0] > top[2] * 1.5, 'red upper half must remain at the top; landscape source must not be auto-rotated');
    assert.ok(bottom[2] > bottom[0] * 1.5, 'blue lower half must remain at the bottom; landscape source must not be auto-rotated');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server transcoder accepts a full sixty-second clip and rejects longer ranges', async () => {
  assert.equal(VIDEO_TRANSCODE_LIMITS.maxClipSeconds, 60);
  assert.equal(VIDEO_TRANSCODE_LIMITS.maxOutputBytes, 16 * 1024 * 1024);
  const dir = mkdtempSync(join(tmpdir(), 'bankresaneh-one-minute-video-test-'));
  const input = join(dir, 'sixty-seconds.webm');
  try {
    const generated = spawnSync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=16x16:r=1:d=60',
      '-an', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8',
      '-f', 'webm', input,
    ], { encoding: 'utf8', timeout: 60000 });
    assert.equal(generated.status, 0, generated.stderr || 'Could not generate sixty-second WebM fixture');
    const output = await transcodeVideoToMp4(readFileSync(input), 0, 60);
    assert.equal(output.subarray(4, 8).toString('ascii'), 'ftyp');
    assert.ok(output.length > 1000 && output.length <= 16 * 1024 * 1024);
    const outputPath = join(dir, 'sixty-seconds.mp4');
    writeFileSync(outputPath, output);
    const probe = spawnSync(ffmpegPath, [
      '-hide_banner', '-i', outputPath, '-f', 'null', '-',
    ], { encoding: 'utf8', timeout: 60000 });
    assert.equal(probe.status, 0, probe.stderr || 'Could not decode sixty-second MP4');
    assert.match(probe.stderr, /Duration: 00:01:00/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await assert.rejects(() => transcodeVideoToMp4(Buffer.from('x'), 0, 61), /Clip range/);
  await assert.rejects(() => transcodeVideoToMp4(Buffer.from('x'), -1, 1), /Clip range/);
});

test('social branding crops portrait footage full-bleed instead of centering a small portrait over blur', async () => {
  assert.ok(ffmpegPath, 'ffmpeg-static must provide a platform binary');
  const dir = mkdtempSync(join(tmpdir(), 'bankresaneh-social-crop-test-'));
  const input = join(dir, 'portrait.mp4');
  try {
    const generated = spawnSync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=240x320:r=24:d=1',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', input,
    ], { encoding: 'utf8', timeout: 60000 });
    assert.equal(generated.status, 0, generated.stderr || 'Could not generate portrait MP4 fixture');
    const logos = await sharp({ create: { width: 160, height: 32, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toBuffer();
    const output = await brandVideoForSocial(readFileSync(input), logos);
    const outputPath = join(dir, 'branded.mp4');
    writeFileSync(outputPath, output);
    const frame = spawnSync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-i', outputPath,
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
    ], { encoding: 'buffer', timeout: 60000, maxBuffer: 10 * 1024 * 1024 });
    assert.equal(frame.status, 0, frame.stderr?.toString() || 'Could not decode branded MP4');
    const meta = await sharp(frame.stdout).metadata();
    assert.equal(meta.width, 1280);
    assert.equal(meta.height, 720);
    const { data, info } = await sharp(frame.stdout).raw().toBuffer({ resolveWithObject: true });
    for (const [x, y] of [[24, 360], [1256, 360]]) {
      const offset = (y * info.width + x) * info.channels;
      assert.ok(data[offset] > 150 && data[offset + 1] < 100 && data[offset + 2] < 100,
        'source footage must extend to both horizontal edges; no centered portrait/blur composition');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
