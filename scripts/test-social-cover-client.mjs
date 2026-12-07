import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/lib/social-cover.ts', import.meta.url), 'utf8');
const start = source.indexOf('export async function composeSocialCover16x9');
const end = source.indexOf('/** Convenience', start);
assert(start >= 0 && end > start, '16:9 social cover composer must exist');
const composer = source.slice(start, end);
assert(composer.includes('drawFloatingGlassFrame'), 'approved floating gold frame must be reused');
assert(composer.includes('drawBottomBrandLockup'), 'two official logos must remain beneath the frame');
assert(composer.includes('if (!appMark || !organizationMark) throw new Error'), 'cover generation must fail rather than omit either official logo');
assert(!composer.includes('programName') && !composer.includes('drawProgramName'), 'programme name/banner must not be drawn over the photo');
assert(source.includes('social-banner-template.png') && source.includes('destination-out'), 'central banner surface must be punched out while preserving the original frame and film strip');
assert(source.includes('W * 0.78'), 'two official logos must stay in the approved lower-right lockup');
console.log('PASS client cover retains the approved floating gold frame, transparent photo area and two official logos.');
