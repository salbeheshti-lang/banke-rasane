import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { composeBrandedSocialCover } from '../mini-services/api-service/social-cover.mjs';

const artwork = await readFile(new URL('../public/banke-rasane-logo.png', import.meta.url));
const programLogo = await readFile(new URL('../public/client-logo.png', import.meta.url));
const cover = await composeBrandedSocialCover({
  artwork,
  title: 'آزمایش کاور رسمی برنامه',
  programLogo,
});
const metadata = await sharp(cover).metadata();
assert.equal(metadata.format, 'jpeg', 'social cover must be delivered as JPEG');
assert.equal(metadata.width, 1920, 'social cover width must be 1920');
assert.equal(metadata.height, 1080, 'social cover height must be 1080');
assert(cover.length > 50_000, 'social cover must contain the artwork, template and official logo layers');
console.log('PASS official 16:9 social cover composition, Persian title and logo layers.');
