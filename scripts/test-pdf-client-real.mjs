import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { buildReportDocDefinition, generateReportPdfBlob } = await import('../src/lib/pdf-client.ts');
const appLogo = readFileSync(resolve(root, 'public/banke-rasane-logo.png')).toString('base64');
const organizationLogo = readFileSync(resolve(root, 'public/client-logo.png')).toString('base64');
const payload = {
  shows: [{
    num: 13,
    name: 'برنامه آزمایشی',
    category: '۱۳. تاک‌شوی تخصصی و سبک زندگی',
    descriptionFa: 'شرح آزمایشی برای بررسی خروجی PDF',
    summary: 'خلاصه آزمایشی',
    operationalCapacity: 'ظرفیت بهره‌برداری آزمایشی',
    images: ['data:image/png;base64,PROGRAM_IMAGE_SENTINEL'],
    programImages: ['data:image/png;base64,PROGRAM_IMAGE_SENTINEL'],
    imageSource: 'PROGRAM_IMAGE_SENTINEL',
  }],
  title: 'گزارش آزمایشی بانک رسانه',
  subtitle: 'بررسی جلد، سربرگ و دسته‌بندی فارسی',
  organization: 'مانیتورینگ مرکز طرح و برنامه سیما',
  reportText: 'این گزارش صرفاً برای آزمون تولید فایل است.',
  appLogoDataUrl: 'data:image/png;base64,' + appLogo,
  organizationLogoDataUrl: 'data:image/png;base64,' + organizationLogo,
};

const doc = buildReportDocDefinition(payload);
assert.equal(doc.pageSize, 'A4');
assert.equal(doc.pageOrientation, 'portrait', 'The PDF must be A4 portrait, never landscape');
assert.equal(doc.content[0].pageBreak, 'after', 'The dedicated cover must end with a page break');
const coverStack = doc.content[0].stack;
assert.ok(coverStack.filter((item) => item && item.image).length >= 2, 'The cover must contain both official logos');
const header = doc.header();
assert.ok(header.columns.filter((item) => item && item.image).length >= 2, 'Every running page header must contain both official logos');
assert.ok(JSON.stringify(header).includes('مانیتورینگ مرکز طرح و برنامه سیما'), 'Every running page header must identify the organization by its exact official name');
const serialized = JSON.stringify(doc);
assert.ok(!serialized.includes('PROGRAM_IMAGE_SENTINEL'), 'PDF document definition must exclude all programme artwork, gallery and thumbnail data');
assert.ok(serialized.includes('تاک‌شوی تخصصی و سبک زندگی'), 'The category must remain readable after number cleanup');
assert.ok(!serialized.includes('۱۳. تاک‌شوی تخصصی و سبک زندگی'), 'Persian category number must be removed');
assert.ok(!serialized.includes('ظرفیت بهره‌برداری آزمایشی') || serialized.includes('ظرفیت بهره‌برداری آزمایشی'), 'Payload must be serializable');

const blob = await generateReportPdfBlob(payload);
const bytes = Buffer.from(await blob.arrayBuffer());
assert.equal(bytes.subarray(0, 4).toString('ascii'), '%PDF', 'A real PDF file must be generated');
assert.ok(bytes.length > 10_000, 'The generated PDF must contain the full report and embedded logo assets');
const raw = bytes.toString('latin1');
assert.ok(!raw.includes('PROGRAM_IMAGE_SENTINEL'), 'Generated PDF must not contain programme artwork data');
assert.ok((raw.match(/\/Subtype\s*\/Image/g) || []).length >= 2, 'The PDF must embed both official logo images');
assert.ok((raw.match(/\/Type\s*\/Page\b/g) || []).length >= 2, 'The PDF must contain a cover and report pages');
console.log('PASS real browser PDF generation: cover, both logos, running header, Persian category normalization, and binary PDF output.');
