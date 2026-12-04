import ffmpegPath from 'ffmpeg-static';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_INPUT_BYTES = 200 * 1024 * 1024;
const configuredMaxInputBytes = Number(process.env.BANKRESANEH_VIDEO_MAX_INPUT_BYTES || DEFAULT_MAX_INPUT_BYTES);
const MAX_INPUT_BYTES = Number.isSafeInteger(configuredMaxInputBytes) && configuredMaxInputBytes > 0
  ? configuredMaxInputBytes
  : DEFAULT_MAX_INPUT_BYTES;
const MAX_CLIP_SECONDS = 30;
const TRANSCODE_TIMEOUT_MS = 180_000;

export async function transcodeVideoToMp4(input, startSeconds, endSeconds) {
  if (!ffmpegPath) throw new Error('FFmpeg runtime is not installed for this platform.');
  const inputSize = Buffer.isBuffer(input) || input instanceof Uint8Array ? input.byteLength : Number(input?.size);
  if (!Number.isFinite(inputSize) || inputSize < 1 || inputSize > MAX_INPUT_BYTES) throw new Error('Input video must be between 1 byte and 200 MiB.');
  if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
      startSeconds < 0 || endSeconds <= startSeconds || endSeconds - startSeconds > MAX_CLIP_SECONDS) {
    throw new Error('Clip range must be positive and no longer than 30 seconds.');
  }

  const workDir = await mkdtemp(join(tmpdir(), 'bankresaneh-video-'));
  const inputPath = join(workDir, 'source-video');
  const outputPath = join(workDir, 'edited-video.mp4');
  try {
    if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
      await writeFile(inputPath, input);
    } else if (typeof input?.stream === 'function') {
      await pipeline(Readable.fromWeb(input.stream()), createWriteStream(inputPath));
    } else {
      throw new Error('Unsupported video input stream.');
    }
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-threads', '1',
      '-ss', startSeconds.toFixed(3),
      '-i', inputPath,
      '-t', (endSeconds - startSeconds).toFixed(3),
      // Keep a landscape 16:9 programme output, but avoid the previous split/blur/overlay
      // filter graph: it was CPU-heavy on the free Render instance and made
      // even short clips take several minutes. A single scale+pad pass is
      // materially faster while retaining the complete source frame.
      '-filter_threads', '1',
      '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=0x071b14,fps=24',
      '-map', '0:v:0',
      '-map', '0:a?',
      '-c:v', 'libx264',
      '-threads', '1',
      '-preset', 'ultrafast',
      '-profile:v', 'baseline',
      '-level', '3.1',
      '-pix_fmt', 'yuv420p',
      '-b:v', '1100k',
      '-maxrate', '1400k',
      '-bufsize', '2200k',
      '-c:a', 'aac',
      '-b:a', '64k',
      '-ac', '2',
      '-movflags', '+faststart',
      '-f', 'mp4',
      outputPath,
    ];

    let stderr = '';
    let timedOut = false;
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.stderr.on('data', chunk => {
      if (stderr.length < 12_000) stderr += chunk.toString();
    });
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, TRANSCODE_TIMEOUT_MS);
      child.once('error', error => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', code => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    if (timedOut) throw new Error('Video conversion exceeded the 180-second processing limit.');
    if (exitCode !== 0) throw new Error('FFmpeg could not decode or convert this video: ' + stderr.slice(-1200));
    const output = await readFile(outputPath);
    if (output.length < 12 || output.subarray(4, 8).toString('ascii') !== 'ftyp') {
      throw new Error('FFmpeg output is not a valid MP4 file.');
    }
    if (output.length > MAX_OUTPUT_BYTES) {
      throw new Error('The MP4 output is larger than 8 MiB. Choose a shorter clip or a smaller source video.');
    }
    return output;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export const VIDEO_TRANSCODE_LIMITS = Object.freeze({
  maxInputBytes: MAX_INPUT_BYTES,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  maxClipSeconds: MAX_CLIP_SECONDS,
});
