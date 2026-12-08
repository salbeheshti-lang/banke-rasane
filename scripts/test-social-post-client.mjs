import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/lib/social-post-text.ts', import.meta.url), 'utf8');
for (const required of [
  'show.descriptionFa', 'show.summary', 'show.socialPost', 'show.operationalCapacity',
  'ظرفیت بهره‌برداری', 'show.style', 'show.size', 'show.viewers',
  'show.effects', 'show.layout', 'show.elements', 'show.materials',
  'show.colors', 'show.lighting', 'show.tags', 'show.source',
  'normalizePersianProse', 'fixZwnj',
]) assert(source.includes(required), 'complete post builder must include: ' + required);
assert(source.includes("blocks.join('\\n\\n')"), 'caption sections must use real paragraph breaks');
assert(!source.includes('slice(0, 4096)') && !source.includes('slice(0, 1024)'), 'caption must never be silently truncated');
assert(source.includes('buildProgramPostText'), 'the UI must build the full programme caption');
console.log('PASS client caption includes all descriptions/capacity/specs and never truncates.');
