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

process.stdout.write('PASS: CJK detection and recursive sanitization preserve the input and remove non-Persian glyphs.\\n');
