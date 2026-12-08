import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { composeBrandedSocialCover } from '../mini-services/api-service/social-cover.mjs';

const artwork = await sharp({ create: { width: 1920, height: 1080, channels: 3, background: { r: 20, g: 100, b: 200 } } }).png().toBuffer();
const cover = await composeBrandedSocialCover({ artwork });
const metadata = await sharp(cover).metadata();
assert.equal(metadata.format, 'jpeg', 'social cover must be delivered as JPEG');
assert.equal(metadata.width, 1920, 'social cover width must be 1920');
assert.equal(metadata.height, 1080, 'social cover height must be 1080');
assert(cover.length > 50_000, 'social cover must contain the artwork, gold frame and both official logos');
const framePixels = await sharp(cover).extract({ left: 530, top: 570, width: 1390, height: 420 }).removeAlpha().raw().toBuffer();
let goldPixels = 0;
for (let i = 0; i < framePixels.length; i += 3) {
  const [red, green, blue] = framePixels.subarray(i, i + 3);
  if (red > green * 1.05 && green > blue * 1.1 && red > 100) goldPixels += 1;
}
assert(goldPixels > 100, 'the floating architecture must retain its metallic-gold frame and film-strip details');
const photoHolePixel = await sharp(cover).extract({ left: 1229, top: 720, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
assert(Math.abs(photoHolePixel[0] - 20) < 12 && Math.abs(photoHolePixel[1] - 100) < 12 && Math.abs(photoHolePixel[2] - 200) < 12,
  'the central banner surface must be transparent so the original programme photo remains visible');
const source = await readFile(new URL('../mini-services/api-service/social-cover.mjs', import.meta.url), 'utf8');
assert.match(source, /asset\('banke-rasane-logo\.png'\)/, 'BankResaneh logo must be included');
assert.match(source, /assetFirstAvailable\(\['client-logo\.png', 'client-logo-white\.png'\]\)/, 'organization logo must prefer the official color mark and retain the white fallback');
assert.match(source, /asset\('social-banner-template\.png'\)/, 'the approved floating frame/film-strip asset must be reused');
assert.match(source, /blend: 'dest-out'/, 'the central banner surface must be transparent so the photo remains unobstructed');
assert.doesNotMatch(source, /titleSvg|programName/, 'programme-name lettering must stay removed');
assert.doesNotMatch(source, /fadeSvg|scrimSvg/, 'the final image must not contain a dark footer or logo scrim');
console.log('PASS 16:9 gold-frame social cover with both official logos and no banner/programme title.');
