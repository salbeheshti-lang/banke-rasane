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

assert.ok(source.includes("import { composeSocialBrandLockup } from '@/lib/social-cover'") && source.includes('composeSocialBrandLockup(organizationLogo, 1280, 720)'), 'browser MP4 must reuse the exact same lockup renderer as the visible still cover');
assert.ok(source.includes("image.src = '/client-logo-white.png'"), 'browser MP4 must use the official organization logo asset');
assert.ok(!source.includes('makeLogoSlot') && !source.includes('const gap = 16'), 'video exporter must not maintain a separate logo sizing or spacing implementation');
await access(new URL('../public/banke-rasane-logo.png', import.meta.url));
await access(new URL('../public/client-logo-white.png', import.meta.url));

process.stdout.write('PASS: browser FFmpeg uses valid 16:9 logo scaling and retains audio and the branded marker.\n');
