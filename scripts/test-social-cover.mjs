import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { composeBrandedSocialCover } from '../mini-services/api-service/social-cover.mjs';

const artwork = await readFile(new URL('../public/banke-rasane-logo.png', import.meta.url));
const cover = await composeBrandedSocialCover({ artwork });
const metadata = await sharp(cover).metadata();
assert.equal(metadata.format, 'jpeg', 'social cover must be delivered as JPEG');
assert.equal(metadata.width, 1920, 'social cover width must be 1920');
assert.equal(metadata.height, 1080, 'social cover height must be 1080');
assert(cover.length > 50_000, 'social cover must contain the artwork, gold frame and both official logos');
const topFramePixel = await sharp(cover).extract({ left: 960, top: 28, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
assert(topFramePixel[0] > topFramePixel[2], 'the top border must retain the metallic-gold frame');
const source = await readFile(new URL('../mini-services/api-service/social-cover.mjs', import.meta.url), 'utf8');
assert.match(source, /asset\('banke-rasane-logo\.png'\)/, 'BankResaneh logo must be included');
assert.match(source, /asset\('client-logo-white\.png'\)/, 'organization logo must be included');
assert.doesNotMatch(source, /social-banner-template|titleSvg|programName/, 'banner and programme-name overlay must stay removed');
console.log('PASS 16:9 gold-frame social cover with both official logos and no banner/programme title.');
