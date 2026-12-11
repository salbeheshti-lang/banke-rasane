import assert from 'node:assert/strict';
import { containsCjkText, stripCjkText } from '../src/lib/ai-output-sanitizer.ts';

const sample = {
  overview: 'تحلیل برنامه 中文 قابل استفاده است',
  fieldReviews: [{ analysis: 'قالب مناسب است。', issues: ['ابهام در ساختار日'] }],
  recommendations: ['ساختار برنامه روشن‌تر شود'],
};
assert.equal(containsCjkText(sample), true);
const cleaned = stripCjkText(sample);
assert.equal(containsCjkText(cleaned), false);
assert.equal(cleaned.overview, 'تحلیل برنامه قابل استفاده است');
assert.equal(cleaned.fieldReviews[0].issues[0], 'ابهام در ساختار');
assert.equal(sample.overview.includes('中文'), true, 'sanitizer must not mutate its input');
assert.equal(containsCjkText({ overview: 'تحلیل فارسی' }), false);
const supplementary = 'فارسی 𠀀 𱍐 متن';
assert.equal(containsCjkText(supplementary), true, 'supplementary CJK planes must be detected');
assert.equal(stripCjkText(supplementary), 'فارسی متن', 'supplementary CJK planes must be removed');
const cjkKey = { '分析': 'متن فارسی' };
assert.equal(containsCjkText(stripCjkText(cjkKey)), false, 'CJK object keys must also be sanitized');
const fetchInfoSource = await (await import('node:fs/promises')).readFile(new URL('../src/app/api/central/v1/fetch-show-info/route.ts', import.meta.url), 'utf8');
assert.match(fetchInfoSource, /containsCjkText\(description\)/, 'mixed-script Persian descriptions must be retranslated');
assert.match(fetchInfoSource, /stripCjkText\(info\.description\)/, 'untranslatable CJK glyphs must not leak into imported Persian descriptions');

process.stdout.write('PASS: CJK detection and recursive sanitization preserve the input and remove non-Persian glyphs.\n');
