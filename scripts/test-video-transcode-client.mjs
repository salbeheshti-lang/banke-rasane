import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

const source = await readFile(new URL('../src/lib/video-transcode-client.ts', import.meta.url), 'utf8');
const filter = source.match(/const filter = '([^']+)';/)?.[1] || '';
assert.ok(filter, 'browser video filter must be present');
assert.ok(filter.includes('scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720'));
assert.ok(!filter.includes('scale=269'), 'browser video must not rescale the logo strip away from the still-cover dimensions');
assert.ok(!/scale=w=main_w/.test(filter), 'main_w is not a valid scale-filter variable');
assert.ok(filter.includes('overlay=x=(main_w-overlay_w)/2:y=main_h-overlay_h-18:shortest=1'), 'the browser video overlay must use the exact 18px bottom offset of the central still-cover lockup');
assert.ok(source.includes("'-map', '0:a?'"), 'source audio must be retained when present');
assert.ok(source.includes("'-metadata', 'comment=bankresaneh-social-v1'"), 'branded MP4 marker must remain present');
assert.ok(source.includes("'/api/ffmpeg'"), 'Cloudflare must load FFmpeg core from the same-origin proxy before public CDNs');
const proxy = await readFile(new URL('../src/app/api/ffmpeg/[asset]/route.ts', import.meta.url), 'utf8');
assert.ok(proxy.includes("'ffmpeg-core.js'") && proxy.includes("'ffmpeg-core.wasm'") && proxy.includes('FFMPEG_CORE_UNAVAILABLE'), 'same-origin FFmpeg proxy must allow only the pinned core assets and report safe failures');

assert.ok(source.includes("loadBitmap('/banke-rasane-logo.png')"), 'browser MP4 must use the official BankResaneh logo asset');
assert.ok(source.includes("return loadBitmap('/client-logo-white.png')"), 'browser MP4 must use the exact same organization logo asset as the still cover');
assert.ok(!source.includes('CLIENT_BRANDING.logoWhitePath') && !source.includes('CLIENT_BRANDING.logoColorPath'), 'browser MP4 must not substitute a configurable organization logo that changes visible spacing');
assert.ok(source.includes('const gap = 16') && source.includes('strip.width = 115 + 115 + gap') && source.includes('strip.height = 40') && source.includes('context.drawImage(second, 115 + gap'), 'browser video must use the exact two 115×40 slots and 16px gap of the central still cover');
assert.ok(source.includes('Math.min(115 / bitmap.width, 40 / bitmap.height)'), 'video logo images must use the same object-fit:contain sizing as the central still cover');
assert.ok(!source.includes('getImageData') && !source.includes('minX = Math.min'), 'video logos must retain the source transparent padding, matching the still-cover renderer');
await access(new URL('../public/banke-rasane-logo.png', import.meta.url));
await access(new URL('../public/client-logo-white.png', import.meta.url));

process.stdout.write('PASS: browser FFmpeg uses valid 16:9 logo scaling and retains audio and the branded marker.\n');
