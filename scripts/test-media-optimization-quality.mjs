import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';

assert.ok(ffmpegPath, 'ffmpeg-static binary must be available in CI');
const dir = mkdtempSync(join(tmpdir(), 'bankresaneh-media-quality-'));
const source = join(dir, 'source.mkv');
const output = join(dir, 'optimized.mp4');
const run = args => {
  const result = spawnSync(ffmpegPath, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('FFmpeg command failed: ' + (result.stderr || result.stdout || 'unknown error'));
  return result;
};
const probe = file => {
  const result = run(['-hide_banner', '-loglevel', 'info', '-i', file, '-map', '0:v:0', '-vf', 'showinfo', '-fps_mode', 'passthrough', '-f', 'null', '-']);
  const logs = result.stderr || '';
  return { frameCount: (logs.match(/Parsed_showinfo[^\n]*\bn:\s*\d+/g) || []).length, hasAudio: /\bAudio:/i.test(logs) };
};
try {
  run(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=2', '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', source]);
  run(['-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-fps_mode', 'passthrough', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-metadata:s:v:0', 'rotate=0', '-map_metadata', '0', output]);
  assert.ok(statSync(output).size > 0, 'transcoded MP4 must exist');
  const sourceProbe = probe(source);
  const outputProbe = probe(output);
  assert.ok(sourceProbe.frameCount > 0, 'source frames must decode');
  assert.equal(outputProbe.frameCount, sourceProbe.frameCount, 'transcode must preserve decoded frame count');
  assert.equal(outputProbe.hasAudio, sourceProbe.hasAudio, 'transcode must preserve audio presence');
  if (sourceProbe.hasAudio) {
    run(['-hide_banner', '-loglevel', 'error', '-i', source, '-map', '0:a:0', '-f', 'null', '-']);
    run(['-hide_banner', '-loglevel', 'error', '-i', output, '-map', '0:a:0', '-f', 'null', '-']);
  }
  const quality = run(['-hide_banner', '-loglevel', 'info', '-i', source, '-i', output, '-lavfi', '[0:v:0]setpts=PTS-STARTPTS[ref];[1:v:0]setpts=PTS-STARTPTS[dist];[ref][dist]ssim', '-f', 'null', '-']);
  const scores = [...(quality.stderr || '').matchAll(/All:\s*([0-9]+(?:\.[0-9]+)?)/g)];
  const ssim = Number(scores.at(-1)?.[1]);
  assert.ok(Number.isFinite(ssim) && ssim >= 0.96, 'transcode must meet aligned SSIM floor 0.96; got ' + ssim);
  const sourceFps = sourceProbe.frameCount / 2;
  const outputFps = outputProbe.frameCount / 2;
  assert.ok(Math.abs(outputFps - sourceFps) / sourceFps <= 0.005, 'transcode must preserve average frame rate');
  console.log('PASS: video decode, frame count, frame rate, audio presence/decode and aligned SSIM >= 0.96.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
