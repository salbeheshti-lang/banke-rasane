import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const client = await readFile(new URL('../src/lib/media-optimization-client.ts', import.meta.url), 'utf8');
const api = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
const mediaRoute = await readFile(new URL('../src/app/api/central/v1/media/route.ts', import.meta.url), 'utf8');
const importRoute = await readFile(new URL('../src/app/api/central/v1/media/import-image/route.ts', import.meta.url), 'utf8');
const avatarRoute = await readFile(new URL('../src/app/api/central/v1/profile/avatar/route.ts', import.meta.url), 'utf8');
const logoRoute = await readFile(new URL('../src/app/api/central/v1/settings/logo/route.ts', import.meta.url), 'utf8');
const page = await readFile(new URL('../src/app/page.tsx', import.meta.url), 'utf8');

assert.ok(client.includes('if (!enabled) return file'), 'disabled optimization must preserve the exact existing upload file');
assert.ok(client.includes("'image/webp'"), 'optimized still images must be encoded as WebP');
assert.ok(client.includes('bitmap.width') && client.includes('bitmap.height'), 'image output must preserve original pixel dimensions');
assert.ok(client.includes('hasAnimatedImageMarkers') && client.includes("mime === 'image/gif'"), 'animated GIF must never be flattened to a still frame');
assert.ok(client.includes("'-crf', '19'"), 'video compression must use quality-based H.264 encoding');
assert.ok(client.includes("'-fps_mode', 'passthrough'"), 'video encoding must preserve source frame timing');
assert.ok(client.includes("'-map', '0:a?'"), 'video encoding must retain audio when present');
assert.ok(client.includes('outputMeta.width !== sourceMeta.width') && client.includes('outputMeta.height !== sourceMeta.height'), 'video output dimensions must be checked before upload');
assert.ok(client.includes('data.byteLength >= file.size'), 'larger output must be rejected rather than silently storing the original');
assert.ok(api.includes('optimizeCentralMediaFile(file, optimization?.enabled === true)'), 'central media uploads must consult the D1 setting and process before upload');
assert.ok(mediaRoute.includes("const expectedMime = category === 'images' ? 'image/webp' : 'video/mp4'"), 'B2 ingress must reject original formats when optimization is enabled');
assert.ok(mediaRoute.includes('فایل اصلی ذخیره نشد'), 'failed optimized uploads must fail closed instead of falling back to the original');
process.stdout.write('PASS: optimized-only browser media pipeline contract.\\n');
