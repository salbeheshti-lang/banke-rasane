import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

const source = await readFile(new URL('../src/lib/video-transcode-client.ts', import.meta.url), 'utf8');
const filter = source.match(/const filter = '([^']+)';/)?.[1] || '';
assert.ok(filter, 'browser video filter must be present');
assert.ok(filter.includes('scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720'));
assert.ok(filter.includes('[1:v]scale=269:-1[logos]'), 'browser video must scale the exact 403px still-cover logo strip to 269px for 1280px output');
assert.ok(!/scale=w=main_w/.test(filter), 'main_w is not a valid scale-filter variable');
assert.ok(filter.includes('overlay=x=(main_w-overlay_w)/2:y=main_h-overlay_h-main_h*0.015:shortest=1'), 'the browser video overlay must use the same bottom offset as the still-cover lockup');
assert.ok(source.includes("'-map', '0:a?'"), 'source audio must be retained when present');
assert.ok(source.includes("'-metadata', 'comment=bankresaneh-social-v1'"), 'branded MP4 marker must remain present');
assert.ok(source.includes("'/api/ffmpeg'"), 'Cloudflare must load FFmpeg core from the same-origin proxy before public CDNs');
const proxy = await readFile(new URL('../src/app/api/ffmpeg/[asset]/route.ts', import.meta.url), 'utf8');
assert.ok(proxy.includes("'ffmpeg-core.js'") && proxy.includes("'ffmpeg-core.wasm'") && proxy.includes('FFMPEG_CORE_UNAVAILABLE'), 'same-origin FFmpeg proxy must allow only the pinned core assets and report safe failures');

assert.ok(source.includes("loadBitmap('/banke-rasane-logo.png')"), 'browser MP4 must use the official BankResaneh logo asset');
assert.ok(source.includes("return loadBitmap('/client-logo-white.png')"), 'browser MP4 must use the exact same organization logo asset as the still cover');
assert.ok(!source.includes('CLIENT_BRANDING.logoWhitePath') && !source.includes('CLIENT_BRANDING.logoColorPath'), 'browser MP4 must not substitute a configurable organization logo that changes visible spacing');
assert.ok(source.includes('const gap = 23') && source.includes('strip.width = 190 + 190 + gap') && source.includes('context.drawImage(second, 190 + gap'), 'browser video must build the same two 190×84 logo slots and 23px gap as the still cover');
assert.ok(source.includes('const pixels = context.getImageData(0, 0, tile.width, tile.height).data') && source.includes('const trimmed = document.createElement(\'canvas\')'), 'video logo tiles must trim transparent padding without enlarging the visible marks');
assert.ok(source.includes('minX = Math.min(minX, x)') && source.includes('maxX = Math.max(maxX, x)'), 'video logo crop must be based on actual non-transparent pixels');
await access(new URL('../public/banke-rasane-logo.png', import.meta.url));
await access(new URL('../public/client-logo-white.png', import.meta.url));

process.stdout.write('PASS: browser FFmpeg uses valid 16:9 logo scaling and retains audio and the branded marker.\n');
