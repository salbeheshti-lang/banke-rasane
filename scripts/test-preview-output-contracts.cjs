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

const categoryPattern = /[0-9۰-۹٠-٩]+[.．٫]/u;
assert.match(pdfClient, /function cleanCategory[\s\S]*?0-9۰-۹٠-٩[\s\S]*?\.\\s\*/u, 'Browser PDF must remove Latin, Persian and Arabic-Indic category numbers');
assert.match(pdfRoute, categoryPattern, 'Server PDF must support all numeral sets');
assert.match(socialText, /0-9۰-۹٠-٩/, 'Social caption must remove all numeral sets');
assert.match(page, /show\.category\.replace\(\/\^\\s\*\[0-9۰-۹٠-٩\]/, 'Archive cards must remove Persian category numbering');
assert.match(page, /resolveOrganizationLogo/, 'Social cover must fall back to the official organization logo');
assert.match(page, /لوگوی بانک رسانه یا لوگوی سازمان/, 'Cloudflare PDF must stop instead of returning an unbranded report');
assert.match(translation, /translateWithGoogle/, 'Translation must have a second independent fallback provider');
assert.match(translation, /google-gtx/, 'Translation response must identify the provider actually used');
assert.match(sw, /bankresaneh-shell-v5/, 'Preview must invalidate the stale v4 service-worker shell');
assert.match(pdfClient, /pageBreak: 'after'/, 'Browser PDF must retain its dedicated cover');
assert.match(pdfClient, /header: \(\) =>/, 'Browser PDF must retain its running header');
assert.match(pdfClient, /appLogoDataUrl/, 'Browser PDF must include the app logo');
assert.match(pdfClient, /organizationLogoDataUrl/, 'Browser PDF must include the organization logo');
console.log('PASS preview output contracts: PDF, social category numbering, logo fallback, translation fallback, and cache invalidation.');
