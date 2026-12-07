/* eslint @typescript-eslint/no-require-imports: off */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const api = read('mini-services/api-service/index.js');
const pdfFile = read('src/app/api/export-pdf-file/route.ts');
const pdfHtml = read('src/app/api/export-pdf/route.ts');
const page = read('src/app/page.tsx');
const cover = read('src/lib/social-cover.ts');
const serverCover = read('mini-services/api-service/social-cover.mjs');
const apiDockerfile = read('mini-services/api-service/Dockerfile');
const publish = read('src/app/api/publish-social/route.ts');
assert(api.includes("user.role === 'manager') return new Set(Object.keys(ALL_PERMISSIONS))"));
assert(api.includes("admin.role === 'admin' && target.role === 'manager'"));
assert(api.includes("admin.role === 'manager' || isSuperAdmin(admin)"));
assert(!/if\s*\(!user\s*\|\|\s*user\.must_change_password\)/.test(api));
assert(api.includes('mustChangePassword: false'));
assert(!/user\.must_change_password/.test(api), 'legacy password flag must not gate a signed-in session');
assert(api.includes('body.newPassword') && api.includes("'reset_user_password'"));
assert(api.includes('syncShowImageBlob(body.num, body.images, body.programImages)'));
assert(api.includes('syncShowImageBlob(num, merged.images, merged.programImages)'));
assert(page.includes('const latestProgramImage = [...cardImages].reverse().find(isRenderableImage)'));
assert(!/s\.images\[0\]|show\.images\[0\]|programImages/.test(pdfHtml));
assert(!/programImages|show\.images|s\.images/.test(pdfFile));
assert(pdfFile.includes('Running header on EVERY page') && pdfFile.includes('organizationLogoDataUrl'));
assert(cover.includes("const TEMPLATE_URL = '/social-banner-template.png'"));
assert(api.includes("import { composeBrandedSocialCover } from './social-cover.mjs'") && api.includes('composeBrandedSocialCover({'), 'direct Bale/Telegram publishing must use the server-composed branded cover');
assert(serverCover.includes("asset('social-banner-template.png')") && serverCover.includes("asset('client-logo-white.png')") && serverCover.includes("asset('banke-rasane-logo.png')"), 'server cover must use the official template and both official logos');
assert(apiDockerfile.includes('COPY mini-services/api-service/social-cover.mjs') && apiDockerfile.includes('COPY public/social-banner-template.png') && apiDockerfile.includes('fonts-noto-core'), 'Render API container must package the cover renderer, official assets and Persian font');
// Social publishing security regression checks for the manager-controlled channel model.
// Social publishing must be a narrow ID-only proxy. The API owns role checks,
// credential decryption, destination selection, caption construction and audit.
assert(publish.includes("'/api/social-bot/publish'"));
assert(publish.includes('showNums'));
assert(!/token\s*:|chatId\s*:|imageUrl\s*:|videoUrl\s*:|text\s*:/.test(publish), 'browser proxy must not forward credentials or editable post content');
assert(api.includes('social_bot_credentials'));
assert(api.includes("['platform', 'token', 'chatId', 'isPrimary']") && api.includes("['platform', 'destination', 'showNums']"), 'configuration and publishing APIs must accept only their own field sets');
assert(api.includes('social_official_publishers'));
assert(api.includes('createCipheriv') && api.includes('createDecipheriv'));
assert(api.includes("createHash('sha256').update(token, 'utf8')") && api.includes('token_fingerprint') && api.includes('duplicateToken'), 'a bot token cannot be reused across accounts or as a personal copy of the official bot');
assert(api.includes('getSocialEncryptionKey'));
assert(api.includes("destination === 'official'"));
assert(api.includes('isDesignatedAdmin'));
assert(api.includes('personalCollision'), 'personal bots cannot target official channel IDs');
assert(api.includes('DELETE FROM social_official_publishers WHERE user_id = ?'), 'admin designation is revoked when an admin loses the role');
assert(api.includes('DELETE FROM social_official_publishers WHERE user_id = ? OR designated_by = ?'), 'user deletion removes social publisher designations');
assert(api.includes('caption.length > maxCaption'), 'API must reject archive captions that exceed platform limits');
assert(api.includes('publish_social_post_attempt') && api.includes('publish_social_post_failed') &&
  api.includes('INSERT INTO activity_log'), 'publisher, destination, program IDs and timestamp must be recorded before sending');
assert(page.includes('showNums: [...shows].sort((a, b) => a.num - b.num).map((show) => show.num)'));
assert(page.includes('readOnly'));
assert(page.includes('if (!canPublishOfficial)') && page.includes('انتشار دستی برای این نقش بسته است'), 'viewers and non-designated admins must not access the unrestricted manual share flow');
assert(!/localStorage\.setItem\(BOT_CONFIG_KEY/.test(page), 'bot tokens must not be stored in browser localStorage');
console.log('PASS release role, password, image-card, PDF-photo exclusion, branding, encrypted social credentials, role-gated archive publishing, and audit policy checks.');
