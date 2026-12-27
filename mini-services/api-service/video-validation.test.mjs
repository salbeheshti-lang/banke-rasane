import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateShowVideos,
  MAX_VIDEO_CLIP_BYTES,
  MAX_VIDEO_REFERENCE_LENGTH,
} from './video-validation.mjs';

const dataVideo = (bytes, mime = 'video/webm') => {
  const groups = Math.floor(bytes / 3);
  const remainder = bytes % 3;
  const payload = 'A'.repeat(groups * 4) + (remainder === 1 ? 'AA==' : remainder === 2 ? 'AAA=' : '');
  return `data:${mime};base64,${payload}`;
};

test('accepts omitted or empty video lists and ordinary hosted links', () => {
  assert.equal(validateShowVideos(undefined).valid, true);
  assert.equal(validateShowVideos([]).valid, true);
  assert.equal(validateShowVideos(['https://example.com/clip.mp4']).valid, true);
});

test('accepts a valid local WebM clip within the 12 MiB limit', () => {
  const result = validateShowVideos([dataVideo(1024)]);
  assert.equal(result.valid, true);
  assert.equal(result.localClipCount, 1);
});

test('accepts a valid Base64 video data URL longer than the hosted-link limit', () => {
  const clip = dataVideo(12 * 1024);
  assert.ok(clip.length > MAX_VIDEO_REFERENCE_LENGTH);
  assert.equal(validateShowVideos([clip]).valid, true);
});

test('rejects malformed or non-base64 data video references', () => {
  assert.equal(validateShowVideos(['data:video/webm,not-base64']).valid, false);
  assert.equal(validateShowVideos(['data:image/png;base64,AAAA']).valid, false);
});

test('rejects a local clip larger than 12 MiB', () => {
  assert.equal(validateShowVideos([dataVideo(MAX_VIDEO_CLIP_BYTES + 1)]).valid, false);
});

test('allows up to five local clips and rejects a sixth', () => {
  const small = dataVideo(1024);
  assert.equal(validateShowVideos(Array(5).fill(small)).valid, true);
  assert.equal(validateShowVideos(Array(6).fill(small)).valid, false);
});

test('rejects non-string and oversized references', () => {
  assert.equal(validateShowVideos([42]).valid, false);
  assert.equal(validateShowVideos(['x'.repeat(4097)]).valid, false);
});

test('allows unrelated edits to legacy records already over the new clip limit', () => {
  const legacyClips = Array(6).fill(dataVideo(1024));
  assert.equal(validateShowVideos(legacyClips, legacyClips).valid, true);
  assert.equal(validateShowVideos([...legacyClips, dataVideo(1024)], legacyClips).valid, false);
});
