import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const b2 = read('src/lib/central-b2.ts');
const media = read('src/app/api/media/[id]/route.ts');
const centralMedia = read('src/app/api/central/v1/media/route.ts');
const importImage = read('src/app/api/central/v1/media/import-image/route.ts');
const avatar = read('src/app/api/central/v1/profile/avatar/route.ts');
const logo = read('src/app/api/central/v1/settings/logo/route.ts');
const centralGenre = read('src/app/api/central/v1/genres/[id]/file/route.ts');
const genre = read('src/app/api/genres/[id]/file/route.ts');
const wrangler = JSON.parse(read('wrangler.jsonc'));
const health = read('src/app/api/health/route.ts');
const apiRoot = read('src/app/api/route.ts');
const readiness = read('src/app/api/internal/ready/route.ts');

const start = b2.indexOf('export async function verifyB2ObjectSha256(');
const end = b2.indexOf('export const CENTRAL_MEDIA_CATEGORIES', start);
assert.ok(start >= 0 && end > start, 'single-read verification helper must exist');
const verifier = b2.slice(start, end);
assert.match(verifier, /expectedMime\?: string/);
assert.match(verifier, /x-amz-meta-sha256/);
assert.match(verifier, /content-type/);
assert.equal((verifier.match(/\bfetch\(/g) || []).length, 1, 'integrity verification must use one B2 GET');

for (const [name, source, mimeExpression] of [
  ['central media multipart/complete upload', centralMedia, 'mime'],
  ['image import', importImage, 'mime'],
  ['profile avatar', avatar, 'mime'],
  ['settings logo', logo, 'mime'],
  ['central genre attachment', centralGenre, 'type.mime'],
  ['legacy genre attachment', genre, 'mime'],
]) {
  assert.ok(source.includes('verifyB2ObjectSha256(') && source.includes(', ' + mimeExpression + ')'), name + ' must verify metadata and bytes in one request');
  assert.doesNotMatch(source, /const head = await b2Head\(/, name + ' must not perform a redundant pre-verification read');
}

assert.match(centralGenre, /const existingObject = await b2Head\(objectKey\)/, 'deterministic genre-file overwrite guard must remain');
assert.match(media, /public, max-age=60, s-maxage=300/, 'public media responses must be edge-cacheable');
assert.doesNotMatch(media, /Vary/, 'Workers Cache must retain native Range slicing');
assert.match(media, /Cache-Control', 'public, max-age=60, s-maxage=300'/, 'all public media responses must use the shared cache policy');
assert.match(media, /private, no-store/, 'private documents and backups must remain uncached');
assert.match(health, /Cache-Control': 'no-store, private'/, 'health response must not be cached');
assert.match(apiRoot, /Cache-Control": "no-store, private"/, 'API root response must not be cached');
assert.equal((readiness.match(/Cache-Control/g) || []).length, 2, 'both readiness success and failure responses must be uncached');
assert.equal(wrangler.cache?.enabled, true, 'Workers Cache must be enabled for Main');
assert.equal(wrangler.env?.qa?.cache?.enabled, false, 'QA caching remains disabled');

console.log('PASS: B2 upload verification uses one Class B read; Main public media is edge-cacheable; private media and QA remain uncached.');
