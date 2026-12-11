import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

const source = await readFile(new URL('../src/lib/video-transcode-client.ts', import.meta.url), 'utf8');
const filter = source.match(/const filter = '([^']+)';/)?.[1] || '';
assert.ok(filter, 'browser video filter must be present');
assert.ok(filter.includes('scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720'));
assert.ok(filter.includes('[1:v]scale=246:-1[logos]'), 'logo width must be a fixed valid scale expression for 1280px output');
assert.ok(!/scale=w=main_w/.test(filter), 'main_w is not a valid scale-filter variable');
assert.ok(filter.includes('overlay=x=(main_w-overlay_w)/2:y=main_h-overlay_h-36:shortest=1'), 'the browser video overlay must stop when the source clip ends');
assert.ok(source.includes("'-map', '0:a?'"), 'source audio must be retained when present');
assert.ok(source.includes("'-metadata', 'comment=bankresaneh-social-v1'"), 'branded MP4 marker must remain present');
assert.ok(source.includes("'/api/ffmpeg'"), 'Cloudflare must load FFmpeg core from the same-origin proxy before public CDNs');
const proxy = await readFile(new URL('../src/app/api/ffmpeg/[asset]/route.ts', import.meta.url), 'utf8');
assert.ok(proxy.includes("'ffmpeg-core.js'") && proxy.includes("'ffmpeg-core.wasm'") && proxy.includes('FFMPEG_CORE_UNAVAILABLE'), 'same-origin FFmpeg proxy must allow only the pinned core assets and report safe failures');

assert.ok(source.includes("loadBitmap('/banke-rasane-logo.png')"), 'browser MP4 must use the official BankResaneh logo asset');
assert.ok(source.includes('CLIENT_BRANDING.logoWhitePath'), 'browser MP4 must use the official organization logo asset');
assert.ok(source.includes('loadOfficialOrganizationLogo()') && source.includes('CLIENT_BRANDING.logoWhitePath') && source.includes('CLIENT_BRANDING.logoColorPath'), 'browser MP4 must use the official organization logo with the color asset as fallback');
assert.ok(source.includes('strip.width = 246; strip.height = 40') && source.includes('context.drawImage(second, 131, 0)'), 'video logo strip must use the same 115×40 slots and 16-pixel gap as the still cover');
assert.ok(source.includes('const scale = Math.min(115 / bitmap.width, 40 / bitmap.height)') && source.includes('context.drawImage(bitmap, (115 - width) / 2, (40 - height) / 2, width, height)'), 'video logo tiles must preserve the original transparent canvas and match object-fit:contain on the still cover');
assert.ok(!source.includes('getImageData(') && !source.includes('const cropWidth = maxX - minX + 1'), 'video logo tiles must not crop transparent padding and enlarge the visible marks');
await access(new URL('../public/banke-rasane-logo.png', import.meta.url));
await access(new URL('../public/client-logo-white.png', import.meta.url));

process.stdout.write('PASS: browser FFmpeg uses valid 16:9 logo scaling and retains audio and the branded marker.\n');
