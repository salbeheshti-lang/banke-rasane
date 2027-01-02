import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

const source = await readFile(new URL('../src/lib/video-transcode-client.ts', import.meta.url), 'utf8');
const serverTranscoder = await readFile(new URL('../mini-services/api-service/video-transcode.mjs', import.meta.url), 'utf8');
const serverApi = await readFile(new URL('../mini-services/api-service/index.js', import.meta.url), 'utf8');
const mainPage = await readFile(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
assert.ok(mainPage.includes('authenticated FFmpeg MP4 trim/transcode, max 60 seconds'), 'Main social video clip editor must advertise the sixty-second limit');
assert.ok(mainPage.includes('clipLength > 60') && mainPage.includes('Math.min(60, d)'), 'Main social video clip editor must validate and default to sixty seconds');
assert.ok(mainPage.includes('start + 60') && mainPage.includes('end - next > 60') && mainPage.includes('حداکثر ۶۰ ثانیه'), 'Main social video trim handles, slider range and validation message must all use sixty seconds');
assert.ok(mainPage.includes('end - start > 60') && mainPage.includes('end - start <= 60') && mainPage.includes('/ ۰۱:۰۰'), 'Main social video processing button and duration indicator must allow sixty seconds');
assert.ok(!mainPage.includes('clipLength > 30') && !mainPage.includes('start + 30') && !mainPage.includes('end - next > 30') && !mainPage.includes('Math.min(30, d)') && !mainPage.includes('حداکثر ۳۰ ثانیه') && !mainPage.includes('end - start > 30') && !mainPage.includes('/ ۰۰:۳۰'), 'Main social video clip editor must not retain a thirty-second cap');
assert.ok(source.includes('const MAX_CLIP_SECONDS = 60') && source.includes('duration > MAX_CLIP_SECONDS'), 'browser social-video processing must allow clips up to exactly sixty seconds');
assert.ok(source.includes('const MAX_OUTPUT_BYTES = 16 * 1024 * 1024'), 'browser branded video must allow a one-minute MP4 output');
assert.ok(source.includes("compressionMode: SocialVideoCompressionMode = 'standard'") && source.includes("compressionMode === 'super'"), 'social video must expose normal and super compression profiles');
assert.ok(source.includes("compressionMode === 'super' ? '800k' : '1400k'"), 'super compression must reduce video bitrate without changing the duration argument');
assert.ok(source.includes("'-t', duration.toFixed(3)"), 'both compression profiles must keep the selected clip duration unchanged');
assert.ok(mainPage.includes("setCompressionMode('super')") && mainPage.includes('فوق‌فشرده') && mainPage.includes('undefined, compressionMode'), 'Main clip editor must expose and pass the super-compression choice');
assert.ok(serverTranscoder.includes('const MAX_CLIP_SECONDS = 60') && serverTranscoder.includes('const MAX_OUTPUT_BYTES = 16 * 1024 * 1024'), 'server video transcoding must allow one-minute clips and matching output size');
assert.ok(serverApi.includes('حداکثر ۶۰ ثانیه') && serverApi.includes('بیشتر از ۱۶ مگابایت'), 'server API validation and output errors must match the one-minute contract');
const filter = source.match(/const filter = '([^']+)';/)?.[1] || '';
assert.ok(filter, 'browser video filter must be present');
assert.ok(filter.includes('scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720'), 'video output must keep its own 16:9 frame');
assert.ok(!/scale=w=main_w/.test(filter), 'main_w is not a valid scale-filter variable');
assert.ok(filter.includes('overlay=x=0:y=0:shortest=1:format=auto[v]'), 'transparent full-frame logo canvas must be composited without shifting its bottom-centred marks');
assert.ok(source.includes("'-map', '0:a?'"), 'source audio must be retained when present');
assert.ok(source.includes("'-metadata', 'comment=bankresaneh-social-v1'"), 'branded MP4 marker must remain present');
assert.ok(source.includes("'/api/ffmpeg'"), 'Cloudflare must load FFmpeg core from the same-origin proxy before public CDNs');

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
