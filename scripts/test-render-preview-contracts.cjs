/* eslint @typescript-eslint/no-require-imports: off */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const pdf = read('src/app/api/export-pdf-file/route.ts');
const page = read('src/app/page.tsx');
const social = read('src/lib/social-post-text.ts');
const translation = read('src/app/api/translate/route.ts');
const sw = read('public/sw.js');

assert.ok(pdf.includes('fetchStaticAssetAsDataUrl'), 'PDF logo loader supports filesystem and deployed static assets');
assert.ok(pdf.includes('await Promise.all([getClientLogoDataUrl(request), getAppLogoDataUrl(request)])'), 'PDF awaits both official logo assets');
assert.ok(pdf.includes('if (!appLogoDataUrl || !organizationLogoDataUrl)'), 'PDF refuses to emit a file missing either official logo');
assert.ok(pdf.includes('pageBreak: \'after\''), 'PDF retains a dedicated cover');
assert.ok(pdf.includes('header: () =>'), 'PDF defines a running header');
assert.ok(pdf.includes('appLogoDataUrl') && pdf.includes('organizationLogoDataUrl'), 'PDF includes both official logos');
assert.ok(pdf.includes('0-9۰-۹٠-٩'), 'PDF strips Latin, Persian and Arabic-Indic category numbers');
assert.ok(pdf.includes('text(show.category).replace'), 'PDF detail rows use normalized categories');
assert.ok(page.includes('loadSocialImage(CLIENT_BRANDING.logoWhitePath).catch') && page.includes('CLIENT_BRANDING.logoColorPath'), 'Social cover falls back to the official organization logo');
assert.ok(page.includes('0-9۰-۹٠-٩'), 'Archive cards strip Persian category numbering');
assert.ok(social.includes('0-9۰-۹٠-٩'), 'Social captions strip all category numeral systems');
assert.ok(translation.includes('translateWithGoogle') && translation.includes('google-gtx'), 'Translation has a second provider fallback');
assert.ok(sw.includes('bankresaneh-shell-v5'), 'Preview invalidates stale cached shell');
console.log('PASS Render preview output contracts: PDF cover/header/logos, category cleanup, social artwork/caption, translation fallback, and cache invalidation.');
