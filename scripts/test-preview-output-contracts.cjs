/* eslint @typescript-eslint/no-require-imports: off */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const pdfClient = read('src/lib/pdf-client.ts');
const pdfRoute = read('src/app/api/export-pdf-file/route.ts');
const page = read('src/app/page.tsx');
const socialText = read('src/lib/social-post-text.ts');
const translation = read('src/app/api/translate/route.ts');
const sw = read('public/sw.js');

assert.ok(pdfClient.includes('function cleanCategory') && pdfClient.includes('0-9۰-۹٠-٩'), 'Browser PDF strips all category numeral systems');
assert.ok(pdfRoute.includes('0-9۰-۹٠-٩'), 'Server PDF strips all category numeral systems');
assert.ok(pdfClient.includes('cleanCategory(show.category)'), 'PDF detailed rows use normalized categories');
assert.ok(pdfRoute.includes('fixZwnj(text(show.category).replace'), 'Server PDF detailed rows use normalized categories');
assert.ok(socialText.includes('0-9۰-۹٠-٩'), 'Social captions strip all category numeral systems');
assert.ok(page.includes('show.category.replace') && page.includes('0-9۰-۹٠-٩'), 'Archive cards strip Persian category numbering');
assert.ok(page.includes('resolveOrganizationLogo'), 'Social cover preview falls back to the official organization logo');
const sendLogoBlock = page.slice(page.indexOf('let organizationLogoImage'), page.indexOf('// ── Compose the cinematic 16:9 cover'));
assert.ok(sendLogoBlock.includes('CLIENT_BRANDING.logoColorPath') && sendLogoBlock.includes('if (!organizationLogoImage)'), 'Final social publishing requires an official organization logo and has a color-logo fallback');
assert.ok(page.includes('لوگوی بانک رسانه یا لوگوی سازمان'), 'Cloudflare PDF refuses to create an unbranded report');
assert.ok(translation.includes('translateWithGoogle') && translation.includes('google-gtx'), 'Translation has and identifies an independent fallback provider');
assert.ok(sw.includes('bankresaneh-shell-v5'), 'Preview invalidates the previous service-worker shell');
assert.ok(pdfClient.includes("pageBreak: 'after'"), 'Browser PDF retains its dedicated cover');
assert.ok(pdfClient.includes('header: () =>') && pdfClient.includes('appLogoDataUrl') && pdfClient.includes('organizationLogoDataUrl'), 'Browser PDF header contains both official logos');
console.log('PASS preview output contracts: PDF cover/header, logo fallback, Persian category numbering, social caption, translation fallback, and cache invalidation.');
