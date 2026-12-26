import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

const source = await readFile(new URL('../src/lib/video-transcode-client.ts', import.meta.url), 'utf8');
const filter = source.match(/const filter = '([^']+)';/)?.[1] || '';
assert.ok(filter, 'browser video filter must be present');
assert.ok(filter.includes('scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720'), 'video output must keep its own 16:9 frame');
assert.ok(!/scale=w=main_w/.test(filter), 'main_w is not a valid scale-filter variable');
assert.ok(filter.includes('overlay=x=0:y=0:shortest=1:format=auto[v]'), 'transparent full-frame logo canvas must be composited without shifting its bottom-centred marks');
assert.ok(source.includes("'-map', '0:a?'"), 'source audio must be retained when present');
assert.ok(source.includes("'-metadata', 'comment=bankresaneh-social-v1'"), 'branded MP4 marker must remain present');
assert.ok(source.includes("'/api/ffmpeg'"), 'Cloudflare must load FFmpeg core from the same-origin proxy before public CDNs');
assert.ok(source.includes("'-preset', 'ultrafast'") && source.includes("'-b:v', '1500k'") && source.includes("'-maxrate', '1700k'"), '60-second export must use the faster bounded H.264 encode profile');
assert.ok(source.includes('readEncodedVideoDuration') && source.includes('actualDuration > MAX_CLIP_SECONDS + 0.15'), 'the actual encoded duration must be checked before upload');
assert.ok(source.includes("'-ss', start.toFixed(3), '-t', duration.toFixed(3), '-noautorotate', '-i', inputName"), 'the source input itself must be duration-limited before encoding');
assert.ok(source.includes('240_000') && source.includes('ffmpeg.terminate()'), 'video processing must stop with a clear error instead of waiting indefinitely');
assert.ok(source.includes('MAX_CLIP_SECONDS = 60') && source.includes('MAX_OUTPUT_BYTES = 16 * 1024 * 1024'), 'the branded export must enforce a 60-second maximum within a 16 MB output cap');
const page = await readFile(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
assert.ok(page.includes('clipLength > 60') && page.includes('Math.min(60, d)') && page.includes('حداکثر ۶۰ ثانیه'), 'the social video editor controls, default selection and visible limit must all allow 60 seconds');

// Video branding is intentionally independent from the still-cover renderer.
assert.ok(!source.includes("from '@/lib/social-cover'"), 'video must not import or reuse the still-cover design');
assert.ok(source.includes('async function createLogoStrip()'), 'video must build its own transparent logo canvas');
assert.ok(source.includes('const width = 1280') && source.includes('const height = 720'), 'video logo canvas must match the video frame');
assert.ok(source.includes('function getVisibleLogoBounds(logo: HTMLImageElement)'), 'video must inspect the visible alpha bounds of each source logo');
assert.ok(source.includes('const appWidth = appBounds.width * appScale') && source.includes('const orgWidth = orgBounds.width * orgScale'), 'video must size each logo from its trimmed visible artwork');
assert.ok(source.includes('left + appWidth') && source.includes('const opticalOverlap = 0') && source.includes('const left = (width - appWidth - orgWidth + opticalOverlap) / 2'), 'visible logo artwork must be centred with the explicit optical overlap applied to the cropped marks');
assert.ok(source.includes('const bottom = 18'), 'the logo pair must sit at the bottom of the video frame');
assert.ok(source.includes("image.src = '/client-logo-white.png'"), 'video must use the official organization logo asset');
assert.ok(source.includes("image.src = '/banke-rasane-logo.png'"), 'video must use the official Banke Rasane logo asset');
assert.ok(!source.includes('composeSocialBrandLockup'), 'video must not reuse the still-cover lockup renderer');

const proxy = await readFile(new URL('../src/app/api/ffmpeg/[asset]/route.ts', import.meta.url), 'utf8');
assert.ok(proxy.includes("'ffmpeg-core.js'") && proxy.includes("'ffmpeg-core.wasm'") && proxy.includes('FFMPEG_CORE_UNAVAILABLE'), 'same-origin FFmpeg proxy must allow only the pinned core assets and report safe failures');
await access(new URL('../public/banke-rasane-logo.png', import.meta.url));
await access(new URL('../public/client-logo-white.png', import.meta.url));

process.stdout.write('PASS: video uses its own transparent full-frame canvas with two official logos side by side at bottom centre; still-cover renderer remains separate.\\n');
