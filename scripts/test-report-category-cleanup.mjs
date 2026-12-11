import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cleanReportCategory } from '../src/lib/report-category.ts';

assert.equal(cleanReportCategory('۱۳. تاک‌شوی تخصصی و سبک زندگی'), 'تاک‌شوی تخصصی و سبک زندگی');
assert.equal(cleanReportCategory('۳. تاک‌شوی مصاحبه‌محور | ۱۳. تاک‌شوی تخصصی و سبک زندگی'), 'تاک‌شوی مصاحبه‌محور | تاک‌شوی تخصصی و سبک زندگی');
assert.equal(cleanReportCategory('13. Interview | ٤. News'), 'Interview | News');
assert.equal(cleanReportCategory('   ١٣. Arabic-Indic digits  '), 'Arabic-Indic digits');
assert.equal(cleanReportCategory('بدون شماره'), 'بدون شماره');
assert.equal(cleanReportCategory('', 'سایر'), 'سایر');
assert.equal(cleanReportCategory('۳. اول | | ۴. دوم'), 'اول | دوم');

for (const path of [
  'src/lib/pdf-client.ts',
  'src/app/api/export-pdf-file/route.ts',
  'src/app/api/export-pdf/route.ts',
  'src/app/page.tsx',
]) {
  const source = await readFile(new URL('../' + path, import.meta.url), 'utf8');
  assert.ok(source.includes('cleanReportCategory'), path + ' must use the shared category cleaner');
}
const serverPdf = await readFile(new URL('../src/app/api/export-pdf-file/route.ts', import.meta.url), 'utf8');
assert.ok(!serverPdf.includes(String.raw`replace(/^\\s*[0-9۰-۹٠-٩]+`), 'server PDF must not use a double-escaped whitespace regex');

process.stdout.write('PASS: numbered category prefixes are removed consistently in PDF, Excel and multi-category values.\\n');
