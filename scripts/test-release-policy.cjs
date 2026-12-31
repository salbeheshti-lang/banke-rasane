/* eslint @typescript-eslint/no-require-imports: off */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const api = read('mini-services/api-service/index.js');
const pdfFile = read('src/app/api/export-pdf-file/route.ts');
const pdfClient = read('src/lib/pdf-client.ts');
const pdfHtml = read('src/app/api/export-pdf/route.ts');
const page = read('src/app/page.tsx');
const profileTabStart = page.indexOf('function ProfileTab(');
const profileTabEnd = page.indexOf('\n// --- Tab:', profileTabStart + 1);
const profileTab = page.slice(profileTabStart, profileTabEnd > profileTabStart ? profileTabEnd : undefined);
const cover = read('src/lib/social-cover.ts');
const serverCover = read('mini-services/api-service/social-cover.mjs');
const centralPublish = read('src/app/api/central/v1/social-bot/publish/route.tsx');
const videoClient = read('src/lib/video-transcode-client.ts');
const socialConfig = read('src/app/api/central/v1/social-bot/config/route.ts');
const socialPost = read('mini-services/api-service/social-post-text.mjs');
const centralUsersApi = read('src/app/api/central/v1/users/[id]/route.ts');
const centralUsersListApi = read('src/app/api/central/v1/users/route.ts');
const packageJson = JSON.parse(read('package.json'));
const afterPack = read('scripts/after-pack.cjs');
const apiDockerfile = read('mini-services/api-service/Dockerfile');
const publish = read('src/app/api/publish-social/route.ts');
const serverAuth = read('src/lib/server-auth.ts');
const wranglerConfig = read('wrangler.jsonc');
const cloudflareWorkflow = read('.github/workflows/cloudflare-preview.yml');
const mainDeployWorkflow = read('.github/workflows/deploy-main-cloudflare.yml');
const previewMigrationsConfig = read('wrangler.preview-migrations.jsonc');
const previewAdminSeed = read('scripts/seed-worker-preview-admin.cjs');
const previewSmoke = read('scripts/test-pr385-worker-preview.cjs');
assert(api.includes("user.role === 'manager') return new Set(Object.keys(ALL_PERMISSIONS))"));
assert(api.includes("admin.role === 'admin' && target.role === 'manager'"));
assert(api.includes("admin.role === 'manager' || isSuperAdmin(admin)"));
assert(!/if\s*\(!user\s*\|\|\s*user\.must_change_password\)/.test(api));
assert(api.includes('mustChangePassword: false'));
assert(!/user\.must_change_password/.test(api), 'legacy password flag must not gate a signed-in session');
assert(!serverAuth.includes('password-change-required') && !/if\s*\(user\.mustChangePassword\)/.test(serverAuth), 'legacy mustChangePassword flag must not block authenticated feature permissions');
assert(!fs.existsSync(path.join(__dirname, '..', 'render.yaml')), 'Render deployment configuration must remain removed');
assert(!wranglerConfig.includes('BANKRESANEH_API_BASE') && !wranglerConfig.includes('onrender.com'), 'Main and QA Workers must not proxy application traffic to Render');
assert(!cloudflareWorkflow.includes('onrender.com'), 'Cloudflare deployment workflow must not depend on a Render API origin');
assert(mainDeployWorkflow.includes('--head -o /dev/null') && mainDeployWorkflow.includes('probe_failed=1') && mainDeployWorkflow.includes('D1 row repairs') && mainDeployWorkflow.includes('never downloads the full media file'), 'Main media deployment checks must use bodyless bounded HEAD probes and fail closed without D1/B2 writes');
assert(mainDeployWorkflow.includes('wrangler rollback --name bankresaneh-visual-preview') && mainDeployWorkflow.includes("steps.media-probe.outcome == 'failure'"), 'Main must roll back only when the live media gate fails after deployment');
assert(wranglerConfig.includes('bankresaneh-central-qa') && wranglerConfig.includes('BANKRESANEH_DB'), 'QA Worker must bind directly to central QA D1');
assert(wranglerConfig.includes('"previews"') && wranglerConfig.includes('bankresaneh-main-preview') && wranglerConfig.includes('bankresaneh-media-compression-preview') && previewMigrationsConfig.includes('bankresaneh-main-preview') && previewMigrationsConfig.includes('1af0d4c2-8011-4daf-81f4-6906a6f60f78'), 'PR Worker Previews must use the dedicated empty preview D1 and isolated B2 trial bucket under the existing Worker, not Main or a new QA Worker');
assert(cloudflareWorkflow.includes('wrangler preview --name bankresaneh-pr385') && cloudflareWorkflow.includes('steps.preview-base.outputs.ready') && cloudflareWorkflow.includes('wrangler d1 migrations apply bankresaneh-main-preview'), 'the PR preview may deploy only after Preview Base secrets are verified and migrations target the isolated preview database');
assert(previewAdminSeed.includes('BANKRESANEH_AUTH_PEPPER') && previewAdminSeed.includes('BANKRESANEH_SOCIAL_ENCRYPTION_KEY') && previewAdminSeed.includes('scrypt-peppered') && previewAdminSeed.includes('32768') && previewAdminSeed.includes('bankresaneh-main-preview') && !previewAdminSeed.includes('bankresaneh-central'), 'the isolated preview must seed only a preview manager and generate preview-only auth/encryption keys without copying Main users or data');
assert(previewSmoke.includes('/api/central/v1/social-bot/config') && previewSmoke.includes('lockSettings: true') && previewSmoke.includes('lockSettings: false') && previewSmoke.includes('/api/central/v1/decor-source-preview') && !previewSmoke.includes('/api/central/v1/social-bot/publish'), 'Preview smoke tests must verify manager lock and Firecrawl extraction without sending a real Bale post');
assert(!wranglerConfig.includes('"ai"') || !wranglerConfig.includes('"binding": "AI"'), 'the isolated PR Preview must not bind Workers AI or consume the shared daily neuron quota');
assert(!wranglerConfig.includes('BANKRESANEH_API_BASE') && !wranglerConfig.includes('onrender.com'), 'QA Worker must not proxy API traffic to Render');
assert(api.includes('body.newPassword') && api.includes("'reset_user_password'"));
assert(centralUsersApi.includes("if (Number(target.is_super_admin || 0) === 1) return jsonError('حساب مالک سامانه ثابت و غیرقابل تغییر از بخش مدیریت کاربران است', 403)"), 'the system owner account must be immutable for all user-admin updates, including manager actors');
const centralUserPutApi = centralUsersApi.slice(centralUsersApi.indexOf('export async function PUT'), centralUsersApi.indexOf('export async function DELETE'));
assert(!/if\s*\(!actor\.isSuperAdmin\)\s*return jsonError/.test(centralUserPutApi), 'non-owner user managers may edit non-sensitive profile fields; privileged account controls remain owner-only');
assert(centralUsersApi.includes("if (!actor.isSuperAdmin && (body.role !== undefined || body.permissions !== undefined ||"), 'role, permissions, activation and password changes must remain owner-only');
assert(centralUsersApi.includes("if (target.is_super_admin === 1) return jsonError('مدیر اصلی قابل حذف نیست', 403)"), 'the system owner account must not be deletable');
assert(centralUsersApi.includes("if (!actor.isSuperAdmin) return jsonError('حذف حساب کاربران فقط در اختیار مالک اصلی سامانه است', 403)"), 'account deletion must be owner-only at the API boundary');
assert(centralUsersListApi.includes("if (!actor.isSuperAdmin && requestedPermissions.length > 0) return jsonError('اختصاص اولیه کاربران فقط در اختیار مالک اصلی سامانه است', 403)"), 'non-owners may not assign initial permissions even when creating viewer accounts');
const roleSelectorStart = page.indexOf('{/* Role selector — only the original system owner may change another account\'s role. */}');
const roleSelectorEnd = page.indexOf('{/* Suspend/Activate controls', roleSelectorStart);
const roleSelector = page.slice(roleSelectorStart, roleSelectorEnd);
assert(roleSelectorStart >= 0 && roleSelectorEnd > roleSelectorStart, 'user role selector must remain present');
assert(roleSelector.includes("canManagePrivilegedRoles && <option value=\"manager\"") && page.includes("const canManagePrivilegedRoles = currentUser.isSuperAdmin === true;"), 'only the original owner may change roles, regardless of the owner profile role');
assert(!roleSelector.includes("currentUser.role === 'manager' && u.role === 'manager'"), 'manager must be able to change a non-super-admin manager account role repeatedly');
assert(roleSelector.includes("disabled={u.id === currentUser.id || u.isSuperAdmin || !canManagePrivilegedRoles}") && !roleSelector.includes("currentUser.role === 'admin' &&"), 'all non-owner accounts must be unable to change any other account role');
assert(page.includes('setResetPasswordResult({ username: u.username, password: nextPassword })') && page.includes('navigator.clipboard.writeText(resetPasswordResult.password)') && page.includes('رمز جدید آماده است'), 'authorized user manager must see and be able to copy the newly reset password once');
assert(page.includes('رمز قبلی قابل بازیابی نیست؛ رمز جدید پس از بازنشانی نمایش داده می‌شود'), 'user details must clarify that existing passwords are not recoverable');
assert(page.includes('Keep the new password in component memory only') && page.includes('این رمز در پایگاه داده یا سابقهٔ برنامه ذخیره نمی‌شود'), 'plaintext password display must be limited to the reset moment and never persisted');
const favoritesRoute = read('src/app/api/central/v1/favorites/route.ts');
assert(favoritesRoute.includes('authenticateCentralRequest(request)') && favoritesRoute.includes('WHERE user_id = ?') && favoritesRoute.includes('.bind(user.id, showNum'), 'saved programmes must be private to the authenticated user and cannot target another account');
assert(page.includes("currentView === 'favorites'") && page.includes('favoriteNums.includes(show.num)') && page.includes('برنامه‌های ذخیره‌شده'), 'users must have a dedicated saved-programmes page and a detail-view save action');
const resetButton = page.slice(page.indexOf('🔑 تنظیم رمز جدید') - 900, page.indexOf('🔑 تنظیم رمز جدید'));
assert(!resetButton.includes("currentUser.role === 'manager' && u.role === 'manager'"), 'manager must be able to reset another non-owner manager password');
assert(resetButton.includes("u.id !== currentUser.id && !u.isSuperAdmin"), 'password reset must remain unavailable for self and protected owner');
assert(!/user\.passwordHash|user\.password_hash|row\.password_hash/.test(centralUsersApi), 'user directory must never expose password hashes or credentials');
assert(api.includes('syncShowImageBlob(body.num, body.images, body.programImages, body.decorIncluded)'));
assert(api.includes('syncShowImageBlob(num, merged.images, merged.programImages, merged.decorIncluded)'));
assert(api.includes('decorIncluded !== true && Array.isArray(images)'), 'decor-only galleries must never become programme-card artwork');
assert(page.includes('function getShowThumbnail(show: TalkShow, preferDecor = false)'));
assert(page.includes('const selectedDecorImage = decorImages.find(isRenderableImage)') &&
  page.includes('const posterFallback = programmeImages.find(isRenderableImage)') &&
  page.includes("getShowThumbnail(show, genre?.id === 'decor')"),
  'the Decor genre must use its decor gallery first and fall back to programme posters only when no decor photo exists');
assert(page.includes('انتخاب این تصویر به‌عنوان کاور اصلی برنامه') &&
  page.includes('onClick={() => selectAsCover(idx)}') &&
  page.includes('onCoverSelect?.(selected)') &&
  page.split("selectedCoverImage={form.coverImageReference || ''}").length - 1 === 2,
  'both decor and poster galleries must persist the same primary-cover selection for cards and publishing');
assert(!/s\.images\[0\]|show\.images\[0\]|programImages/.test(pdfHtml));
assert(!/programImages|show\.images|s\.images/.test(pdfFile));
assert(pdfFile.includes('Running header on EVERY page') && pdfFile.includes('organizationLogoDataUrl'));
const clientComposer = cover.slice(cover.indexOf('export async function composeSocialCover16x9'), cover.indexOf('/** Convenience', cover.indexOf('export async function composeSocialCover16x9')));
assert(clientComposer.includes('drawFloatingGlassFrame') && clientComposer.includes('drawOfficialPublishLockup'), 'client cover must retain the approved gold frame and the shared official-publisher logo lockup');
assert(clientComposer.includes('drawFloatingGlassFrame') && clientComposer.includes("throw new Error('قاب رسمی انتشار بارگذاری نشد؛ خروجی بدون قاب مجاز نیست.')") &&
  clientComposer.includes('drawFallbackProgramName(ctx, input.programName, W, H)') &&
  clientComposer.includes('if (!coverDrawn)'), 'client cover must require the approved frame and show the programme name only when artwork is absent');
assert(clientComposer.includes("if (!appLogo || !organizationLogo?.naturalWidth || !organizationLogo.naturalHeight)"), 'client cover must fail closed unless both official logos are loaded');
assert(cover.includes('drawCoverPreserveFullImage') && clientComposer.includes('drawCoverPreserveFullImage(ctx, input.cover, W, H)') && cover.includes('foregroundScale = Math.min') && cover.includes("ctx.filter = 'blur(26px) brightness(0.62)'"), 'client covers must preserve every source pixel in a sharp contain foreground and use a softened backdrop only for empty canvas areas');
assert(serverCover.includes("resize(WIDTH, HEIGHT, { fit: 'cover', position: 'centre' })") && serverCover.includes("resize(WIDTH, HEIGHT, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })") && serverCover.includes('.blur(26).modulate({ brightness: 0.62 })'), 'server covers must preserve the complete sharp original over a softened fill backdrop');
assert(centralPublish.includes("objectFit: 'contain', display: 'block'") && !centralPublish.includes("objectFit: 'cover', filter: 'blur(26px) brightness(0.62)'"), 'central publisher must preserve the entire sharp source while avoiding the duplicate blurred artwork layer that previously exceeded Worker CPU limits');
assert(centralPublish.includes("background: hasArtwork ? '#101820'") &&
  centralPublish.includes("objectFit: 'cover', opacity: 0.68, display: 'block'") &&
  centralPublish.includes("objectFit: 'contain', display: 'block'"),
  'landscape photo cover must use a neutral photo-derived fill behind the complete sharp image, never the emerald no-image background');
assert(page.includes("aspectRatio: '9/16', objectFit: 'cover'") && page.includes("aspectRatio: '16/9', objectFit: 'cover'"), 'social preview must fill both portrait and landscape cover frames');
assert(page.includes('src={coverPreviewUrl}') && !page.includes('src={coverPreviewUrl || directImageUrl}'), 'social preview must never silently show raw artwork as the final branded cover');
assert(page.includes('coverPreviewError'), 'social preview must report branded-cover composition failures');
assert(pdfClient.includes("const summary = normalizePersianDisplay(show.summary || '').trim();") && pdfClient.includes("const description = normalizePersianDisplay(show.descriptionFa || '').trim();"), 'client PDF must render summary and description as separate compact blocks without inserting a blank paragraph');
assert(pdfFile.includes("const summary = normalizePersianDisplay(show.summary || '').trim();") && pdfFile.includes("const description = normalizePersianDisplay(show.descriptionFa || '').trim();") && pdfFile.includes('...(summary ? [') && pdfFile.includes('...(description ? ['), 'server PDF must render summary and description as separate flowing blocks without forcing an empty paragraph');
assert(pdfFile.includes('lineHeight: 1.18'), 'server PDF line spacing must remain compact and consistent with the client PDF');
assert(/import \{[^}]*composeBrandedSocialCover[^}]*\} from '\.\/social-cover\.mjs'/.test(api) &&
  api.includes('if (!imageBytes) {') && api.includes('composeBrandedSocialCover({') &&
  api.includes('artwork: null,') && api.includes('programName: show.name || \'برنامه منتخب\''),
  'direct Bale/Telegram publishing must preserve real programme artwork and generate a titled fallback cover only when artwork is absent');
assert(serverCover.includes("assetFirstAvailable(['client-logo-white.png', 'client-logo.png'])") && serverCover.includes("asset('banke-rasane-logo.png')"), 'server cover must use both official logos with a color-logo fallback');
assert(serverCover.includes("stroke=\"#D6AE52\"") && serverCover.includes("asset('banke-rasane-logo.png')") && serverCover.includes("assetFirstAvailable(['client-logo-white.png', 'client-logo.png'])") && serverCover.includes('logoTop = HEIGHT - 27 - 81'), 'server cover must use the approved minimal gold outline and both official logos without a banner');
assert(serverCover.includes('programName') && serverCover.includes('fallbackArtworkSvg(programName)') &&
  serverCover.includes('const hasArtwork = Buffer.isBuffer(artwork) && artwork.length > 0'),
  'server cover must add programme-name text only to the no-artwork fallback');
assert(serverCover.includes('const WIDTH = 1920;') && serverCover.includes('const HEIGHT = 1080;') && serverCover.includes('stroke=\"#D6AE52\"'), 'server cover must retain the approved 16:9 artwork canvas and gold outline');
assert(serverCover.includes("assetFirstAvailable(['client-logo-white.png', 'client-logo.png'])") && serverCover.includes(".trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 8 })") && serverCover.includes('prepareLogo(appLogoBytes, 225, 81)') && serverCover.includes('prepareLogo(asset(\'banke-rasane-logo.png\'), 150, 54)') && serverCover.includes('const logoGap = 0') && serverCover.includes('const gap = 0'), 'server cover and video must trim transparent padding and join visible official marks with zero gap');
assert(!api.includes('REPORT_LOGO_FILE') || !api.includes('configuredOrganizationLogo'), 'social publishing must not substitute the separate report-export logo for the official organization identity');
assert(page.includes('shows[0].coverImageReference') && page.includes('(shows[0].programImages || []).find(isValidCoverReference)') && page.includes('(shows[0].images || []).find(isValidCoverReference)'), 'preview must prioritize the saved primary cover from either gallery, then use the first available programme or decor image');
assert(page.includes('directProgramName, shows[0]?.num, shows[0]?.hasImage, shows[0]?.imageSource, shows[0]?.imageUpdatedAt, organizationLogoPreviewUrl'), 'cover preview must refresh when the selected programme name, number or archived image fallback changes');
assert(page.includes('const [organizationLogoPreviewUrl] = useState(CLIENT_BRANDING.logoWhitePath)') && page.includes('CLIENT_BRANDING.logoWhitePath,\n      CLIENT_BRANDING.logoColorPath'), 'social preview must use the official organization identity, not the separate report-export logo endpoint');
assert(page.includes('const resolveCoverArtwork = async (): Promise<HTMLImageElement | null>') && page.includes('central image route reads the saved programme artwork from D1/B2'), 'cover preview must use the same-origin central image proxy when a saved programme image cannot be loaded directly');
assert(apiDockerfile.includes('COPY mini-services/api-service/social-cover.mjs') && apiDockerfile.includes('COPY mini-services/api-service/social-post-text.mjs') && apiDockerfile.includes('COPY mini-services/api-service/media-storage.mjs') && apiDockerfile.includes('COPY public/banke-rasane-logo.png') && apiDockerfile.includes('COPY public/client-logo-white.png') && apiDockerfile.includes('COPY public/client-logo.png') && apiDockerfile.includes('COPY public/social-banner-template.png'), 'API container must package the cover renderer, complete caption builder, media storage and both official logos');
assert(apiDockerfile.includes('fonts-noto-core') && apiDockerfile.includes('fc-cache -f'), 'API cover must install a Persian-capable font for programme-name fallback artwork');
assert(packageJson.build.extraResources[0].filter.includes('social-cover.mjs') && packageJson.build.extraResources[0].filter.includes('social-post-text.mjs'), 'EXE must package both social publishing modules');
assert(afterPack.includes('socialCoverModule') && afterPack.includes('socialPostModule'), 'EXE packaging smoke test must verify both social modules');
assert(api.includes("import { buildArchiveSocialCaption } from './social-post-text.mjs'"), 'API must use the tested shared caption builder');
assert(socialPost.includes('operational_capacity') && socialPost.includes('🏢 ظرفیت بهره‌برداری:') && socialPost.includes('📺 اطلاعات تولید:') && socialPost.includes('🎨 خلاصه دکور:') && socialPost.includes('✨ ویژگی‌های خاص دکور:') && socialPost.includes('#مسابقه') && socialPost.includes('#تاک_شو') && !socialPost.includes('🗂 دسته‌بندی') && !socialPost.includes('توضیح تکمیلی انتشار') && !socialPost.includes('مواد و مصالح') && !socialPost.includes('رنگ‌آمیزی'), 'shared caption builder must include only approved archive fields and category-specific hashtags');
assert(socialPost.includes("blocks.join('\\n\\n')") && socialPost.includes('maxLength') && !socialPost.includes('slice(0, 4096)'), 'caption builder must keep real paragraph breaks and fit long descriptions without dropping required sections');
// Profile images must follow the same compressed, verified B2 upload path from the actual Profile tab.
assert(profileTabStart >= 0 && profileTabEnd > profileTabStart, 'the main Profile tab must remain independently testable');
assert(profileTab.includes('const [avatarFile, setAvatarFile] = useState<File | null>(null)') &&
  profileTab.includes('prepareProfileAvatar(file)') &&
  profileTab.includes("getCentralApiUrl('profile/avatar')") &&
  profileTab.includes("avatarToSave = String(uploadResult.avatar || '').trim()") &&
  profileTab.includes('reader.readAsDataURL(preparedFile)'),
  'Profile tab avatar saves must use compressed B2 media on Cloudflare and preserve the local/offline data-URL path');
assert(profileTab.includes("accept=\"image/jpeg,image/png,image/webp\"") && profileTab.includes('setAvatarFile(null)'),
  'Profile tab must restrict supported image formats and clear pending avatar uploads when cancelled');
assert(page.includes('reader.readAsDataURL(preparedFile)') &&
  page.includes('prepareProfileAvatar(file)') &&
  !page.includes('if (!usesCentralApi()) throw new Error(\'بارگذاری تصویر پروفایل به فضای مرکزی Cloudflare + B2 نیاز دارد.\')'),
  'the quick profile modal must keep local/offline avatar saving available while using B2 in central mode');

// Personal and official publishing are separate owner-controlled grants.
assert(page.includes("const canEditPostSettings = currentUser.isSuperAdmin === true || currentUser.role === 'admin' || currentUser.role === 'manager'") &&
  page.includes('{canEditPostSettings && shows.length === 1 && programCoverOptions.length > 1 && (') &&
  page.includes('{usesCentralApi() && canEditPostSettings && (') &&
  page.includes('const effectiveDestination = canPublishPersonal && canPublishOfficial') &&
  page.includes('canPublishSelectedDestination') && page.includes('disabled={!botConfig || !canPublishSelectedDestination || sending}') &&
  page.includes('? destination') && !page.includes('hasPrimaryBot ? \'official\' : destination'),
  page.includes("getApiFeatureUrl('api/social-bot/permissions'"), 'the UI must show only granted destinations, allow the owner to manage each user and not block server-shortened long captions');
assert(centralPublish.includes('hasSocialPublishPermission') && centralPublish.includes('if (!permitted)') &&
  centralPublish.includes('مجوز انتشار در کانال شخصی'), 'the central publishing API must independently require an explicit destination grant for non-owners');
const socialPermissionsRoute = read('src/app/api/central/v1/social-bot/permissions/route.ts');
const socialPermissionHelper = read('src/lib/social-publish-permissions.ts');
assert(socialPermissionsRoute.includes('if (!actor.isSuperAdmin)') && socialPermissionsRoute.includes("destination !== 'personal' && destination !== 'official'") &&
  socialPermissionsRoute.includes("role = 'admin'") && socialPermissionHelper.includes("account.role !== 'admin'") &&
  socialPermissionHelper.includes('if (destination === \'personal\') return true') && socialPermissionHelper.includes('social_publish_permissions_migrated_v1'),
  'only the original owner may grant or revoke personal/official publishing and existing official grants migrate once');
assert(socialConfig.includes('if (requestPrimary && !user.isSuperAdmin)') && socialConfig.includes('existing.is_primary === 1 && !user.isSuperAdmin'),
  'only the original owner may designate or remove the official organization bot');
assert(page.includes('data.canDesignatePrimary === true') && page.includes('data.canManagePublishPermissions === true') && page.includes('{canDesignatePrimary && (') && page.includes('توکن مستقل ربات رسمی سازمان') && page.includes('ذخیره توکن مستقل کانال رسمی') && page.includes('مدیریت مجوز انتشار کاربران'), 'the independent official organization-token form and per-user permission editor must follow authenticated server owner flags, not a stale client cache');
const migrationManifest = read('mini-services/api-service/migration-manifest.mjs');
const d1MigrationWorker = read('mini-services/d1-migration-worker/index.js');
assert(migrationManifest.includes("['social_publish_permissions', ['user_id', 'destination']]") && d1MigrationWorker.includes("'social_publish_permissions'") && api.includes('CREATE TABLE IF NOT EXISTS social_publish_permissions'), 'personal and official publishing grants must be included in the future VPS schema and data migration manifest');

// Social publishing security regression checks for immutable-owner destination grants.
// Social publishing must be a narrow ID-only proxy. The API owns role checks,
// credential decryption, destination selection, caption construction and audit.
assert(publish.includes("'/api/social-bot/publish'"));
assert(publish.includes('showNums'));
assert(!/token\s*:|chatId\s*:|imageUrl\s*:|videoUrl\s*:|text\s*:/.test(publish), 'browser proxy must not forward credentials or editable post content');
assert(api.includes('social_bot_credentials'));
assert(api.includes("['platform', 'token', 'chatId', 'isPrimary']") && api.includes("['platform', 'destination', 'showNums']"), 'configuration and publishing APIs must accept only their own field sets');
assert(api.includes("import { mediaStorage } from './media-storage.mjs'"));
const mediaStorageModule = read('mini-services/api-service/media-storage.mjs');
const b2StorageModule = read('mini-services/api-service/backblaze-b2-storage.mjs');
assert(mediaStorageModule.includes('createBackblazeB2Storage') && !mediaStorageModule.includes('node:fs')
  && !mediaStorageModule.includes('BANKRESANEH_STORAGE_ROOT'), 'API media storage must use B2 only and never access a user-selected local directory');
assert(!b2StorageModule.includes('100 GiB') && !b2StorageModule.includes('limitBytes')
  && !b2StorageModule.includes('skipQuotaCheck'), 'B2 uploads must not enforce a global storage quota');
assert(api.includes("mediaStorage.store('images'") && api.includes("mediaStorage.store('videos'") && api.includes("mediaStorage.store('backups'"), 'images, transcoded video and database backups use the B2 media adapter without a global size quota');
assert(api.includes("mediaStorage.store(mediaCategory") && api.includes("mediaStorage.manifest()"), 'genre attachments and migration checksums use the B2 media adapter');
assert(api.includes("pathname === '/api/media/backup-database'") && api.includes("VACUUM INTO"), 'manager backup must be a consistent SQLite snapshot');
assert(/['"]Accept-Ranges['"]:\s*['"]bytes['"]/.test(api) && api.includes('mediaStorage.readRange'), 'saved videos must support browser byte-range playback');
assert(api.includes("pathname === '/api/media/storage'") && api.includes("pathname === '/api/media/manifest'"), 'manager can explicitly inspect B2 usage and migration checksums');
assert(api.includes('social_official_publishers'));
assert(api.includes('social_publish_rate_limits') && api.includes('windowCount >= 5') && api.includes('dayCount >= 50')
  && api.includes('rate_limit_social_publish'), 'social publishing must be rate-limited per user and audited');
assert(api.includes('createCipheriv') && api.includes('createDecipheriv'));
assert(api.includes("createHash('sha256').update(token, 'utf8')") && api.includes('token_fingerprint') && api.includes('duplicateToken'), 'a bot token cannot be reused across accounts or as a personal copy of the official bot');
assert(api.includes('getSocialEncryptionKey'));
assert(api.includes("SELECT platform, chat_id, is_primary, updated_at FROM social_bot_credentials WHERE user_id = ?")
  && api.includes("tokenStoredEncrypted: true"), 'browser receives bot metadata only; plaintext tokens never return from the API');
assert(api.includes("requestPrimary && user.role !== 'manager'"), 'only the manager may configure the official bot');
assert(api.includes("getChat?chat_id=") && api.includes("getChatMember?chat_id=")
  && api.includes("member.result?.can_post_messages === false"), 'bot destination and posting rights must be verified before saving');
assert(api.includes('SELECT num, name, category, country, source, release_year, style, size, viewers, effects, layout, elements, materials, colors, lighting, summary, descriptionFa, operational_capacity, format, socialPost, imdb, wikipedia, youtube, tags, videos, program_images, images, decor_included, image_key, image_updated_at, image_data, image_mime, image_source FROM shows WHERE num IN (')
  && api.includes('normalizeStoredImageRef') && api.includes("source: 'image_key'")
  && api.includes('Caption is composed only from persisted archive fields'), 'published text and media must be rebuilt from saved archive fields, including production year and canonical media key');
assert(api.includes('buildArchiveSocialCaption') && api.includes('operational_capacity') && api.includes('captionLimit'), 'caption must include archive fields and use a platform-aware readable length');
assert(api.includes('if (!imageBytes && show.image_data?.length > 0)') && api.includes("coverSource = 'legacy-image-data'") && api.includes('saved programme artwork could not be loaded; no-image fallback refused'), 'legacy binary artwork remains a fallback, but broken saved programme images stop publication rather than silently using the no-image cover');
assert(page.includes('const effectiveDestination = canPublishPersonal && canPublishOfficial') && page.includes('destination: effectiveDestination') && page.includes('disabled={!hasPersonalBot}'), 'direct publishing must select only a destination explicitly granted by the owner and available for the selected platform');
assert(api.includes("if (rows.length === 1 && !hasImage)") &&
  api.includes('single-program branded cover missing; text-only fallback refused') &&
  api.includes("method=' + methodName + '; image=' + hasImage + '; coverSource=' + coverSource + '; video=' + hasVideo"),
  'a single-program post must never silently degrade to text-only and its sent media method must be audited');
assert(api.includes("platform === 'bale' ? 4096"), 'Bale must use its long single-post caption budget');
assert(page.includes("localStorage.removeItem('bankresaneh_bot_config_v1')"), 'legacy browser-stored bot tokens must be purged');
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


assert(!centralPublish.includes('report_logo_media') && centralPublish.includes("loadStaticAsset('/client-logo-white.png', 'image/png', baseUrl)") && centralPublish.includes('const orgLogo = orgMark.dataUrl'), 'central Cloudflare publishing must use the official organization asset, not the report-export logo');
assert(centralPublish.includes('category: row.category') && centralPublish.includes('releaseYear: row.release_year') && centralPublish.includes('descriptionFa, format, operational_capacity'), 'central Cloudflare captions must derive category hashtags and production year from saved programme data');
const pngTrim = read('src/lib/trim-transparent-png.ts');
assert(pngTrim.includes('new DecompressionStream(\'deflate\')') && pngTrim.includes('new CompressionStream(\'deflate\')') && pngTrim.includes('if (pixels[(y * width + x) * 4 + 3] > 8)'), 'central publisher must physically crop transparent PNG pixels before laying out logos');
assert(centralPublish.includes('left: Math.round(width * 0.0073)') && centralPublish.includes('right: Math.round(width * 0.0073)') && centralPublish.includes('top: Math.round(height * 0.013)') && centralPublish.includes('bottom: Math.round(height * 0.013)') && centralPublish.includes("'px solid #D6AE52'") && centralPublish.includes('bottom: Math.round(18 * scale)') && centralPublish.includes('gap: 0') && centralPublish.includes('marginLeft: 0') && centralPublish.includes('appLogoWidth') && centralPublish.includes('orgLogoWidth') && centralPublish.includes('trimTransparentPngDataUrl') && centralPublish.includes("objectFit: 'contain'"), 'central publish cover must keep the gold frame proportional in both orientations and place two undistorted official logos directly together');
assert(centralPublish.includes('? { width: 360, height: 640 }') && centralPublish.includes('? { width: 288, height: 512 }'), 'portrait cover publishing must start with a low-cost 360x640 render and use a 288x512 fallback while preserving 9:16');
assert(centralPublish.includes('getTrimmedBrandedLogos') && centralPublish.includes('brandedLogoTrimCache'), 'transparent official logo cropping must be cached across warm Worker invocations');
assert(!centralPublish.includes("filter: 'blur(26px) brightness(0.62)'"), 'cover rendering must avoid the duplicated blurred artwork layer');
assert(!centralPublish.includes("new TextDecoder().decode(bytes).includes('bankresaneh-social-v1')"), 'video validation must not decode the entire MP4 into a UTF-16 string');
assert(centralPublish.includes('containsByteSequence(bytes, marker)'), 'MP4 branding marker validation must scan bytes in linear time without allocating a full video string');
assert(centralPublish.includes('const markAuditStage = async') && centralPublish.includes("method=sendPhoto") && centralPublish.includes("method=sendMediaGroup"), 'Bale publish attempts must persist the last processing stage and media dimensions before sending');
assert(centralPublish.includes("coverOrientation === 'portrait' ? 90000 : 60000") && centralPublish.includes("image_resolution=' + coverResolution"), 'portrait sendPhoto receives a longer timeout and failures record final image resolution and byte size');
assert(!centralPublish.includes('rgba(0,0,0,0.46)'), 'central publish cover must not darken the full-brightness programme photo');
assert(videoClient.includes("image.src = '/client-logo-white.png'") && videoClient.includes('async function loadOrganizationLogo()') && !videoClient.includes('CLIENT_BRANDING.logoWhitePath') && !videoClient.includes('CLIENT_BRANDING.logoColorPath'), 'social-video branding must use the exact same fixed organization logo asset as the still cover');
assert(!videoClient.includes("from '@/lib/social-cover'") && videoClient.includes('Video-only branding: trim transparent source margins and join visible marks edge-to-edge') && videoClient.includes('function getVisibleLogoBounds(logo: HTMLImageElement)') && videoClient.includes('const opticalOverlap = 0') && videoClient.includes('left + appWidth'), 'social video must trim source padding and position visible logos edge-to-edge at bottom centre');
assert(videoClient.includes('overlay=x=0:y=0:shortest=1:format=auto[v]'), 'video logo strip is already positioned at the bottom of its transparent full-frame canvas');
assert(cover.includes('function drawOfficialPublishLockup(') && cover.includes('function getVisibleLogoBounds(logo: HTMLImageElement)') && cover.includes('const opticalOverlap = 0') && cover.includes('const totalWidth = appWidth + orgWidth') && cover.includes('drawOfficialPublishLockup(ctx, appLogo, organizationLogo, width, height)') && cover.includes('drawOfficialPublishLockup(ctx, appLogo, organizationLogo, W, H)'), 'browser still cover must crop transparent logo margins and place the visible marks directly together');

const configGetStart = socialConfig.indexOf('export async function GET');
const configGetEnd = socialConfig.indexOf('export async function POST', configGetStart);
const configGet = socialConfig.slice(configGetStart, configGetEnd);
assert(configGetStart >= 0 && configGetEnd > configGetStart, 'central social bot configuration must expose the GET endpoint used by the publish UI');
assert(configGet.includes('social_publish_permissions') && configGet.includes('user.isSuperAdmin') && configGet.includes('canPublishOfficial') && configGet.includes('canPublishPersonal'), 'personal and official destination access must come from explicit owner-managed grants, with owner bypass only');
assert(configGet.includes('WHERE user_id = ? ORDER BY platform') && configGet.includes('FROM social_official_bot_credentials'), 'configuration lookup must return the caller saved bot and authorised primary bot separately');
assert(configGet.includes('canDesignatePrimary') && configGet.includes('canManagePublishPermissions') && configGet.includes('eligibleUsers') && configGet.includes('publisherPermissions'), 'only the immutable owner receives all-user publishing permission controls');
assert(!configGet.includes('token_ciphertext') && !configGet.includes('token_iv') && !configGet.includes('token_auth_tag'), 'configuration GET must never return encrypted bot credentials');


const activityRoute = read('src/app/api/central/v1/activity/route.ts');
const centralAuthChallenge = read('src/app/api/central/v1/auth/challenge/route.ts');
const centralAuthLogin = read('src/app/api/central/v1/auth/login/route.ts');
const centralAuthMe = read('src/app/api/central/v1/auth/me/route.ts');
const centralShowsRoute = read('src/app/api/central/v1/shows/route.ts');
const centralFavoritesRoute = read('src/app/api/central/v1/favorites/route.ts');
const analyticsRoute = read('src/app/api/central/v1/analytics/report/route.ts');
const activityExport = read('src/lib/activity-report-export.ts');
const mediaRoute = read('src/app/api/central/v1/media/route.ts');
const mediaImportRoute = read('src/app/api/central/v1/media/import-image/route.ts');
const socialPublishRoute = read('src/app/api/central/v1/social-bot/publish/route.tsx');
const reportSettingsRoute = read('src/app/api/central/v1/settings/report/route.ts');
assert(!pdfFile.includes('متن انتشار') && !pdfClient.includes('متن انتشار') &&
  !pdfFile.includes('show.socialPost') && !pdfClient.includes('show.socialPost'),
  'archive PDF must never include the social-media publication caption or a publication-text section');
assert(centralPublish.includes("import { buildProgramPostText, buildSocialPublishCaption, SOCIAL_MEDIA_CAPTION_LIMIT, TELEGRAM_MESSAGE_LIMIT } from '@/lib/social-post-text'") &&
  centralPublish.includes('buildProgramPostText({') && centralPublish.includes('socialPost: row.socialPost') &&
  page.includes("getCentralApiUrl('social-bot/publish')"),
  'removing publication captions from archive PDFs must not remove the Cloudflare D1 social publishing pipeline');
assert(activityRoute.includes('FROM users u WHERE EXISTS (SELECT 1 FROM activity_log a WHERE a.user_id = u.id') &&
  activityRoute.includes('activityVisibility') && !activityRoute.includes('SELECT DISTINCT a.user_id AS userId'),
  'activity user filter metadata must use indexed per-user existence checks, not a full DISTINCT scan of activity history');
assert(activityRoute.includes('pageSize + 1') && activityRoute.includes('hasMore') &&
  !activityRoute.includes('SELECT COUNT(*) AS total FROM activity_log') &&
  activityRoute.includes('a.created_at >= ?') && activityRoute.includes('a.action = ?') &&
  activityRoute.includes('a.user_id = ?') && activityRoute.includes('a.details LIKE ?'),
  'activity log API must use read-budget-safe hasMore pagination while preserving server-side filters');
assert(centralAuthChallenge.includes('CENTRAL_AUTH_UNAVAILABLE') && centralAuthLogin.includes('CENTRAL_AUTH_UNAVAILABLE') &&
  centralAuthMe.includes('CENTRAL_SESSION_UNAVAILABLE'),
  'temporary D1/auth failures must return retryable 503 responses without being mistaken for invalid credentials');
assert(centralShowsRoute.includes('CENTRAL_ARCHIVE_UNAVAILABLE') &&
  centralFavoritesRoute.includes('CENTRAL_FAVORITES_UNAVAILABLE'),
  'archive and saved-programme reads must return retryable 503 responses when central D1/auth queries fail');
assert(centralShowsRoute.includes('limit + 1') && centralShowsRoute.includes('pagination: { page, limit, hasMore }') &&
  !centralShowsRoute.includes('SELECT COUNT(*) AS total FROM shows'),
  'central archive pagination must not count the full shows table on every page request');
assert(analyticsRoute.includes('activeUsers') && analyticsRoute.includes('excelExports') &&
  analyticsRoute.includes('actionsByType') && analyticsRoute.includes('categoryDistribution') &&
  analyticsRoute.includes('decorStats') && analyticsRoute.includes('dailyEvents') && analyticsRoute.includes('failedEvents') && analyticsRoute.includes('cancelledEvents'),
  'management analytics must expose active users, export formats, action mix, categories, decor health and daily events');
assert(page.includes('function SettingsReportTab') && page.includes('handleAnalyticsExport') &&
  page.includes('گزارش-فعالیت-و-تحلیل.xlsx') && page.includes('گزارش-فعالیت-و-تحلیل.pdf'),
  'analytics dashboard must provide independent PDF and Excel exports');
assert(page.includes('function SettingsActivityTab') && page.includes('api.getActivityPage') &&
  page.includes('actionFilter') && page.includes('userFilter') && page.includes('fromDate') &&
  page.includes('toDate') && page.includes('hasMore') && page.includes('صفحه بعد') && page.includes('handleExport'),
  'activity log UI must provide server-side filters, hasMore pagination and exports without a full-table count');
assert(mediaRoute.includes('upload_failed') && mediaRoute.includes('upload_cancelled') &&
  mediaRoute.includes('delete_failed') && mediaImportRoute.includes('upload_failed') &&
  mediaImportRoute.includes('upload_cancelled'),
  'failed and cancelled B2 upload/import operations and failed media deletions must be written to the audit log');
assert(socialPublishRoute.includes('publish_social_post_failed') &&
  socialPublishRoute.includes('publish_social_post_attempt') &&
  socialPublishRoute.includes('publish_social_post_cancelled') &&
  socialPublishRoute.includes('publish_social_post'),
  'social publishing audit must preserve attempt, success and failure outcomes');
assert(page.includes('const statusFor = (log: any)') && page.includes('status: statusFor(log)') &&
  page.includes('upload_cancelled') && page.includes('publish_social_post_failed') && page.includes('publish_social_post_cancelled'),
  'activity log must display and export recorded operation outcomes without inventing statuses');

assert(reportSettingsRoute.includes('analyticsTitle') && reportSettingsRoute.includes('analyticsSubtitle') &&
  reportSettingsRoute.includes('activityTitle') && reportSettingsRoute.includes('activitySubtitle'),
  'analytics and activity report models must persist independent PDF titles and subtitles');
assert(page.includes('settings.analyticsTitle') && page.includes('settings.activityTitle') &&
  page.includes('activitySubtitle +') && page.includes('analyticsSubtitle +'),
  'each report model must use its own persisted PDF title and subtitle');

assert(activityExport.includes('exportRowsToExcel') && activityExport.includes('exportRowsToPdf') &&
  activityExport.includes('@digicole/pdfmake-rtl') && activityExport.includes('exceljs'),
  'activity and analytics exports must use real XLSX and Persian RTL PDF generation');

// Main/QA integration safeguards: explicit env, backup and checksum-gated B2 migration.
const b2MigrationWorkflow = read('.github/workflows/b2-selected-media-migration.yml');
const b2ManifestExporter = read('scripts/export-b2-media-manifest.mjs');
assert(b2MigrationWorkflow.includes("if: github.ref == 'refs/heads/main'") && b2MigrationWorkflow.includes('default: dry-run') && b2MigrationWorkflow.includes('b2-production-migration'), 'production B2 media copy must be manually dispatched from Main and protected by its dedicated environment');
assert(b2MigrationWorkflow.includes('B2_SOURCE_BUCKET: bankresaneh-media-test') && b2MigrationWorkflow.includes('B2_DESTINATION_BUCKET: bankresaneh-media-prod') && b2MigrationWorkflow.includes('--database bankresaneh-central') && b2MigrationWorkflow.includes('--database bankresaneh-central-qa') && b2MigrationWorkflow.includes('--referenced-only') && b2MigrationWorkflow.includes('filter-b2-media-manifest.mjs') && b2MigrationWorkflow.includes('--supplement-manifest tool-results/b2-media-manifest-qa-missing.json') && !b2MigrationWorkflow.includes('--object-id 61153a46-2af6-460c-ae85-1c376cc86e82'), 'B2 migration must dynamically include every QA-referenced object missing from Main and must not hardcode a single supplement');
assert(b2MigrationWorkflow.includes('B2_MIGRATION_CONFIRM: copy-missing-only') && b2MigrationWorkflow.includes('B2_MIGRATION_ALLOW_NON_ATOMIC_CREATE: YES') && b2MigrationWorkflow.includes('--apply'), 'B2 writes must require both explicit no-overwrite migration acknowledgements');
assert(b2ManifestExporter.includes('--show-nums') && b2ManifestExporter.includes('--referenced-only') && b2ManifestExporter.includes('json_each(s.images)') && b2ManifestExporter.includes('json_each(s.program_images)') && b2ManifestExporter.includes('FROM users WHERE avatar LIKE') && b2ManifestExporter.includes('FROM genre_files WHERE media_id') && b2ManifestExporter.includes('FROM media_attributions'), 'B2 manifest export must include exact D1 references from programme images, profile avatars, genre files and media attributions');
for (const secret of ['B2_KEY_ID','B2_APPLICATION_KEY','BANKRESANEH_AUTH_PEPPER','BANKRESANEH_SOCIAL_ENCRYPTION_KEY','BANKRESANEH_AI_ENCRYPTION_KEY','TAVILY_API_KEY','TAVILY_DECOR_API_KEY','TAVILY_SEARCH_API_KEY','SERPER_API_KEY','FIRECRAWL_API_KEY','DEEPSEEK_TEXT_API_KEY','DEEPSEEK_VISION_API_KEY']) assert(cloudflareWorkflow.includes(secret), `Main deployment must block until required production secret ${secret} exists`);
assert(cloudflareWorkflow.includes("github.event_name == 'workflow_dispatch' && inputs.deploy_main == true"), 'Main Worker deployment and migrations must require an explicit manual dispatch approval');
assert(cloudflareWorkflow.includes('inputs.confirm_main_d1_backup == true') && cloudflareWorkflow.includes('inputs.confirm_main_media_copy == true'), 'Main deployment must require explicit D1 backup and B2 checksum-copy confirmations');
assert(cloudflareWorkflow.includes('bankresaneh-central-qa') && cloudflareWorkflow.includes('bankresaneh-central'), 'QA and Main D1 targets must remain distinct in deployment workflow');
const qaDeployWorkflow = read('.github/workflows/deploy-central-qa.yml');
assert(!cloudflareWorkflow.includes('refs/heads/fix/qa-reports-users-activity-2026-12-09') && !cloudflareWorkflow.includes("github.ref != 'refs/heads/main' && steps.config.outputs.ready == 'true'"), 'Cloudflare Preview must never deploy QA; the dedicated QA workflow owns the QA Worker');
assert(cloudflareWorkflow.includes('bunx wrangler deploy --config wrangler.jsonc') && !cloudflareWorkflow.includes('wrangler deploy --env=\"\"'), 'Main Worker must deploy through the root Wrangler environment without an empty env selector');
assert(qaDeployWorkflow.includes('wrangler secret list --env qa --config wrangler.jsonc') && qaDeployWorkflow.includes('wrangler d1 migrations apply bankresaneh-central-qa --env qa --remote --config wrangler.jsonc') && qaDeployWorkflow.includes('wrangler deploy --env qa --config wrangler.jsonc'), 'QA secrets, migrations and deployment must explicitly target env.qa');

const centralSocialSettings = read('src/app/api/central/v1/settings/social-publishing/route.ts');
assert(centralSocialSettings.includes("user.role !== 'manager' && !hasCentralPermission(user, 'manage_settings')") &&
  centralSocialSettings.includes("setting_key = 'social_publishing'") &&
  centralSocialSettings.includes('publicUrl') && centralSocialSettings.includes('signatureLinkLabel'),
  'only the manager or a user with manage_settings may change the shared public URL and social signature');
assert(page.includes('لینک و امضای انتهای پست') && page.includes('ذخیره لینک و امضای انتشار') &&
  page.includes("api/central/v1/settings/social-publishing"),
  'the manager must be able to edit and preview the public link and signature from social bot settings');
assert(centralPublish.includes("fetchDirectImageOnEdge(value, 6000)") &&
  centralPublish.includes('candidateRows') && centralPublish.includes('.slice(0, 4)') &&
  centralPublish.includes("parse_mode: 'HTML'") && centralPublish.includes('linkedCaption.markdown') && centralPublish.includes("platform === 'telegram' ? linkedCaption.html : linkedCaption.markdown"),
  'social publication must bound stale artwork resolution and send a clickable platform-native link in photo, video and text captions (Telegram HTML; Bale Markdown)');
assert(centralPublish.includes("platform === 'telegram' ? { supports_streaming: true } : {}"), 'Bale media albums must not receive the Telegram-only supports_streaming option');
const decorTextOptimizer = read('src/app/api/central/v1/optimize-decor-text/route.ts');
const socialConfigPost = socialConfig.slice(socialConfig.indexOf('export async function POST'));
assert(socialConfig.includes('readSocialBotSettingsLocked') && socialConfig.includes('writeSocialBotSettingsLocked') && socialConfig.includes('settingsLocked'), 'social bot configuration lock state must be stored and returned by the central API');
assert(socialConfigPost.includes('input.lockSettings') && socialConfigPost.includes('!user.isSuperAdmin') && socialConfigPost.includes('settingsLocked && !user.isSuperAdmin') && socialConfigPost.includes('return fail(\'تغییر تنظیمات ربات‌ها توسط مدیر قفل شده است\', 423)'), 'only the manager can change the lock, and a locked configuration rejects other accounts at the API boundary');
assert(socialConfig.includes('if (settingsLocked && !user.isSuperAdmin) return fail(\'تغییر تنظیمات ربات‌ها توسط مدیر قفل شده است\', 423)'), 'locked configuration cannot be removed by another account');
assert(page.includes('handleToggleSocialBotSettingsLock') && page.includes('قفل تغییر تنظیمات ربات‌ها') && page.includes('disabled={settingsLocked && !canDesignatePrimary}'), 'the manager receives a lock toggle and other users cannot edit or clear bot settings while the lock is active');

assert(socialConfigPost.includes('if (!token)') && socialConfigPost.includes('decryptSocialToken(existing.token_ciphertext') &&
  socialConfigPost.includes('socialTokenFingerprint(token)'), 'saved personal bot credentials may be safely reused server-side when changing personal channel details; tokens remain hidden from the browser');
assert(socialConfigPost.includes("input.destination === 'official'") && socialConfigPost.includes('social_official_bot_credentials') && socialConfigPost.includes("destination: 'official'"), 'the owner must save an independent encrypted official bot token and channel, separate from personal credentials');
assert(centralPublish.includes('FROM social_official_bot_credentials') && centralPublish.includes('FROM social_bot_credentials WHERE user_id = ? AND platform = ? AND is_primary = 0'), 'official publishing must use the dedicated organisation credential while personal publishing remains user-scoped');
assert(page.includes('توکن مستقل ربات رسمی سازمان') && page.includes('destination: \'official\'') && page.includes('ذخیره توکن مستقل کانال رسمی'), 'the owner UI must expose a separate official token input and save action');
assert(centralPublish.includes('const bodyBudget = Math.max(180, captionLimit - signatureLength - 8)') &&
  centralPublish.includes('buildSocialPostForRow(row, bodyBudget)') &&
  centralPublish.includes('پس از کوتاه‌سازی ایمن') &&
  !centralPublish.includes('متن کوتاه یا چندپیامی ارسال نشد'),
  'single-programme photo captions must be shortened before sending to the 1,024-character platform limit rather than rejected at 1,096 characters');
assert(page.includes('(!token && !hasSavedConfig)') &&
  page.includes('توکن مالک یا ربات رسمی سازمان از شما درخواست نمی‌شود') &&
  page.includes('برای استفاده از توکن ذخیره‌شده خالی بگذارید'),
  'a viewer can use only their own personal bot, and a previously saved credential can be reused without exposing or re-entering the token');
assert(decorTextOptimizer.includes('همان استاندارد ویرایشی مسیر بهینه‌سازی توضیحات برنامه را اجرا کن') &&
  decorTextOptimizer.includes('متن کامل و چندبندیِ منسجم و جزئی‌تر باقی بماند'),
  'decor full-text optimization must follow the programme-description editor standard without collapsing the full text into a short summary');
assert(page.includes('setSignatureSettingsReady(true);') &&
  page.includes('setPublishPublicUrl(window.location.origin);'),
  'the publish-signature settings save action must not remain disabled after a recoverable settings-read failure');

console.log('PASS release role, password, image-card, PDF-photo exclusion, branding, encrypted social credentials, role-gated archive publishing, and audit policy checks.');
) && previewAdminSeed.includes('bankresaneh-main-preview') && !previewAdminSeed.includes('bankresaneh-central'), 'the isolated preview must seed only a preview manager and generate preview-only auth/encryption keys without copying Main users or data');

assert(!wranglerConfig.includes('BANKRESANEH_API_BASE') && !wranglerConfig.includes('onrender.com'), 'QA Worker must not proxy API traffic to Render');
assert(api.includes('body.newPassword') && api.includes("'reset_user_password'"));
assert(centralUsersApi.includes("if (Number(target.is_super_admin || 0) === 1) return jsonError('حساب مالک سامانه ثابت و غیرقابل تغییر از بخش مدیریت کاربران است', 403)"), 'the system owner account must be immutable for all user-admin updates, including manager actors');
const centralUserPutApi = centralUsersApi.slice(centralUsersApi.indexOf('export async function PUT'), centralUsersApi.indexOf('export async function DELETE'));
assert(!/if\s*\(!actor\.isSuperAdmin\)\s*return jsonError/.test(centralUserPutApi), 'non-owner user managers may edit non-sensitive profile fields; privileged account controls remain owner-only');
assert(centralUsersApi.includes("if (!actor.isSuperAdmin && (body.role !== undefined || body.permissions !== undefined ||"), 'role, permissions, activation and password changes must remain owner-only');
assert(centralUsersApi.includes("if (target.is_super_admin === 1) return jsonError('مدیر اصلی قابل حذف نیست', 403)"), 'the system owner account must not be deletable');
assert(centralUsersApi.includes("if (!actor.isSuperAdmin) return jsonError('حذف حساب کاربران فقط در اختیار مالک اصلی سامانه است', 403)"), 'account deletion must be owner-only at the API boundary');
assert(centralUsersListApi.includes("if (!actor.isSuperAdmin && requestedPermissions.length > 0) return jsonError('اختصاص اولیه کاربران فقط در اختیار مالک اصلی سامانه است', 403)"), 'non-owners may not assign initial permissions even when creating viewer accounts');
const roleSelectorStart = page.indexOf('{/* Role selector — only the original system owner may change another account\'s role. */}');
const roleSelectorEnd = page.indexOf('{/* Suspend/Activate controls', roleSelectorStart);
const roleSelector = page.slice(roleSelectorStart, roleSelectorEnd);
assert(roleSelectorStart >= 0 && roleSelectorEnd > roleSelectorStart, 'user role selector must remain present');
assert(roleSelector.includes("canManagePrivilegedRoles && <option value=\"manager\"") && page.includes("const canManagePrivilegedRoles = currentUser.isSuperAdmin === true;"), 'only the original owner may change roles, regardless of the owner profile role');
assert(!roleSelector.includes("currentUser.role === 'manager' && u.role === 'manager'"), 'manager must be able to change a non-super-admin manager account role repeatedly');
assert(roleSelector.includes("disabled={u.id === currentUser.id || u.isSuperAdmin || !canManagePrivilegedRoles}") && !roleSelector.includes("currentUser.role === 'admin' &&"), 'all non-owner accounts must be unable to change any other account role');
assert(page.includes('setResetPasswordResult({ username: u.username, password: nextPassword })') && page.includes('navigator.clipboard.writeText(resetPasswordResult.password)') && page.includes('رمز جدید آماده است'), 'authorized user manager must see and be able to copy the newly reset password once');
assert(page.includes('رمز قبلی قابل بازیابی نیست؛ رمز جدید پس از بازنشانی نمایش داده می‌شود'), 'user details must clarify that existing passwords are not recoverable');
assert(page.includes('Keep the new password in component memory only') && page.includes('این رمز در پایگاه داده یا سابقهٔ برنامه ذخیره نمی‌شود'), 'plaintext password display must be limited to the reset moment and never persisted');
const favoritesRoute = read('src/app/api/central/v1/favorites/route.ts');
assert(favoritesRoute.includes('authenticateCentralRequest(request)') && favoritesRoute.includes('WHERE user_id = ?') && favoritesRoute.includes('.bind(user.id, showNum'), 'saved programmes must be private to the authenticated user and cannot target another account');
assert(page.includes("currentView === 'favorites'") && page.includes('favoriteNums.includes(show.num)') && page.includes('برنامه‌های ذخیره‌شده'), 'users must have a dedicated saved-programmes page and a detail-view save action');
const resetButton = page.slice(page.indexOf('🔑 تنظیم رمز جدید') - 900, page.indexOf('🔑 تنظیم رمز جدید'));
assert(!resetButton.includes("currentUser.role === 'manager' && u.role === 'manager'"), 'manager must be able to reset another non-owner manager password');
assert(resetButton.includes("u.id !== currentUser.id && !u.isSuperAdmin"), 'password reset must remain unavailable for self and protected owner');
assert(!/user\.passwordHash|user\.password_hash|row\.password_hash/.test(centralUsersApi), 'user directory must never expose password hashes or credentials');
assert(api.includes('syncShowImageBlob(body.num, body.images, body.programImages, body.decorIncluded)'));
assert(api.includes('syncShowImageBlob(num, merged.images, merged.programImages, merged.decorIncluded)'));
assert(api.includes('decorIncluded !== true && Array.isArray(images)'), 'decor-only galleries must never become programme-card artwork');
assert(page.includes('function getShowThumbnail(show: TalkShow, preferDecor = false)'));
assert(page.includes('const selectedDecorImage = decorImages.find(isRenderableImage)') &&
  page.includes('const posterFallback = programmeImages.find(isRenderableImage)') &&
  page.includes("getShowThumbnail(show, genre?.id === 'decor')"),
  'the Decor genre must use its decor gallery first and fall back to programme posters only when no decor photo exists');
assert(page.includes('انتخاب این تصویر به‌عنوان کاور اصلی برنامه') &&
  page.includes('onClick={() => selectAsCover(idx)}') &&
  page.includes('onCoverSelect?.(selected)') &&
  page.split("selectedCoverImage={form.coverImageReference || ''}").length - 1 === 2,
  'both decor and poster galleries must persist the same primary-cover selection for cards and publishing');
assert(!/s\.images\[0\]|show\.images\[0\]|programImages/.test(pdfHtml));
assert(!/programImages|show\.images|s\.images/.test(pdfFile));
assert(pdfFile.includes('Running header on EVERY page') && pdfFile.includes('organizationLogoDataUrl'));
const clientComposer = cover.slice(cover.indexOf('export async function composeSocialCover16x9'), cover.indexOf('/** Convenience', cover.indexOf('export async function composeSocialCover16x9')));
assert(clientComposer.includes('drawFloatingGlassFrame') && clientComposer.includes('drawOfficialPublishLockup'), 'client cover must retain the approved gold frame and the shared official-publisher logo lockup');
assert(clientComposer.includes('drawFloatingGlassFrame') && clientComposer.includes("throw new Error('قاب رسمی انتشار بارگذاری نشد؛ خروجی بدون قاب مجاز نیست.')") &&
  clientComposer.includes('drawFallbackProgramName(ctx, input.programName, W, H)') &&
  clientComposer.includes('if (!coverDrawn)'), 'client cover must require the approved frame and show the programme name only when artwork is absent');
assert(clientComposer.includes("if (!appLogo || !organizationLogo?.naturalWidth || !organizationLogo.naturalHeight)"), 'client cover must fail closed unless both official logos are loaded');
assert(cover.includes('drawCoverPreserveFullImage') && clientComposer.includes('drawCoverPreserveFullImage(ctx, input.cover, W, H)') && cover.includes('foregroundScale = Math.min') && cover.includes("ctx.filter = 'blur(26px) brightness(0.62)'"), 'client covers must preserve every source pixel in a sharp contain foreground and use a softened backdrop only for empty canvas areas');
assert(serverCover.includes("resize(WIDTH, HEIGHT, { fit: 'cover', position: 'centre' })") && serverCover.includes("resize(WIDTH, HEIGHT, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })") && serverCover.includes('.blur(26).modulate({ brightness: 0.62 })'), 'server covers must preserve the complete sharp original over a softened fill backdrop');
assert(centralPublish.includes("objectFit: 'contain', display: 'block'") && !centralPublish.includes("objectFit: 'cover', filter: 'blur(26px) brightness(0.62)'"), 'central publisher must preserve the entire sharp source while avoiding the duplicate blurred artwork layer that previously exceeded Worker CPU limits');
assert(centralPublish.includes("background: hasArtwork ? '#101820'") &&
  centralPublish.includes("objectFit: 'cover', opacity: 0.68, display: 'block'") &&
  centralPublish.includes("objectFit: 'contain', display: 'block'"),
  'landscape photo cover must use a neutral photo-derived fill behind the complete sharp image, never the emerald no-image background');
assert(page.includes("aspectRatio: '9/16', objectFit: 'cover'") && page.includes("aspectRatio: '16/9', objectFit: 'cover'"), 'social preview must fill both portrait and landscape cover frames');
assert(page.includes('src={coverPreviewUrl}') && !page.includes('src={coverPreviewUrl || directImageUrl}'), 'social preview must never silently show raw artwork as the final branded cover');
assert(page.includes('coverPreviewError'), 'social preview must report branded-cover composition failures');
assert(pdfClient.includes("const summary = normalizePersianDisplay(show.summary || '').trim();") && pdfClient.includes("const description = normalizePersianDisplay(show.descriptionFa || '').trim();"), 'client PDF must render summary and description as separate compact blocks without inserting a blank paragraph');
assert(pdfFile.includes("const summary = normalizePersianDisplay(show.summary || '').trim();") && pdfFile.includes("const description = normalizePersianDisplay(show.descriptionFa || '').trim();") && pdfFile.includes('...(summary ? [') && pdfFile.includes('...(description ? ['), 'server PDF must render summary and description as separate flowing blocks without forcing an empty paragraph');
assert(pdfFile.includes('lineHeight: 1.18'), 'server PDF line spacing must remain compact and consistent with the client PDF');
assert(/import \{[^}]*composeBrandedSocialCover[^}]*\} from '\.\/social-cover\.mjs'/.test(api) &&
  api.includes('if (!imageBytes) {') && api.includes('composeBrandedSocialCover({') &&
  api.includes('artwork: null,') && api.includes('programName: show.name || \'برنامه منتخب\''),
  'direct Bale/Telegram publishing must preserve real programme artwork and generate a titled fallback cover only when artwork is absent');
assert(serverCover.includes("assetFirstAvailable(['client-logo-white.png', 'client-logo.png'])") && serverCover.includes("asset('banke-rasane-logo.png')"), 'server cover must use both official logos with a color-logo fallback');
assert(serverCover.includes("stroke=\"#D6AE52\"") && serverCover.includes("asset('banke-rasane-logo.png')") && serverCover.includes("assetFirstAvailable(['client-logo-white.png', 'client-logo.png'])") && serverCover.includes('logoTop = HEIGHT - 27 - 81'), 'server cover must use the approved minimal gold outline and both official logos without a banner');
assert(serverCover.includes('programName') && serverCover.includes('fallbackArtworkSvg(programName)') &&
  serverCover.includes('const hasArtwork = Buffer.isBuffer(artwork) && artwork.length > 0'),
  'server cover must add programme-name text only to the no-artwork fallback');
assert(serverCover.includes('const WIDTH = 1920;') && serverCover.includes('const HEIGHT = 1080;') && serverCover.includes('stroke=\"#D6AE52\"'), 'server cover must retain the approved 16:9 artwork canvas and gold outline');
assert(serverCover.includes("assetFirstAvailable(['client-logo-white.png', 'client-logo.png'])") && serverCover.includes(".trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 8 })") && serverCover.includes('prepareLogo(appLogoBytes, 225, 81)') && serverCover.includes('prepareLogo(asset(\'banke-rasane-logo.png\'), 150, 54)') && serverCover.includes('const logoGap = 0') && serverCover.includes('const gap = 0'), 'server cover and video must trim transparent padding and join visible official marks with zero gap');
assert(!api.includes('REPORT_LOGO_FILE') || !api.includes('configuredOrganizationLogo'), 'social publishing must not substitute the separate report-export logo for the official organization identity');
assert(page.includes('shows[0].coverImageReference') && page.includes('(shows[0].programImages || []).find(isValidCoverReference)') && page.includes('(shows[0].images || []).find(isValidCoverReference)'), 'preview must prioritize the saved primary cover from either gallery, then use the first available programme or decor image');
assert(page.includes('directProgramName, shows[0]?.num, shows[0]?.hasImage, shows[0]?.imageSource, shows[0]?.imageUpdatedAt, organizationLogoPreviewUrl'), 'cover preview must refresh when the selected programme name, number or archived image fallback changes');
assert(page.includes('const [organizationLogoPreviewUrl] = useState(CLIENT_BRANDING.logoWhitePath)') && page.includes('CLIENT_BRANDING.logoWhitePath,\n      CLIENT_BRANDING.logoColorPath'), 'social preview must use the official organization identity, not the separate report-export logo endpoint');
assert(page.includes('const resolveCoverArtwork = async (): Promise<HTMLImageElement | null>') && page.includes('central image route reads the saved programme artwork from D1/B2'), 'cover preview must use the same-origin central image proxy when a saved programme image cannot be loaded directly');
assert(apiDockerfile.includes('COPY mini-services/api-service/social-cover.mjs') && apiDockerfile.includes('COPY mini-services/api-service/social-post-text.mjs') && apiDockerfile.includes('COPY mini-services/api-service/media-storage.mjs') && apiDockerfile.includes('COPY public/banke-rasane-logo.png') && apiDockerfile.includes('COPY public/client-logo-white.png') && apiDockerfile.includes('COPY public/client-logo.png') && apiDockerfile.includes('COPY public/social-banner-template.png'), 'API container must package the cover renderer, complete caption builder, media storage and both official logos');
assert(apiDockerfile.includes('fonts-noto-core') && apiDockerfile.includes('fc-cache -f'), 'API cover must install a Persian-capable font for programme-name fallback artwork');
assert(packageJson.build.extraResources[0].filter.includes('social-cover.mjs') && packageJson.build.extraResources[0].filter.includes('social-post-text.mjs'), 'EXE must package both social publishing modules');
assert(afterPack.includes('socialCoverModule') && afterPack.includes('socialPostModule'), 'EXE packaging smoke test must verify both social modules');
assert(api.includes("import { buildArchiveSocialCaption } from './social-post-text.mjs'"), 'API must use the tested shared caption builder');
assert(socialPost.includes('operational_capacity') && socialPost.includes('🏢 ظرفیت بهره‌برداری:') && socialPost.includes('📺 اطلاعات تولید:') && socialPost.includes('🎨 خلاصه دکور:') && socialPost.includes('✨ ویژگی‌های خاص دکور:') && socialPost.includes('#مسابقه') && socialPost.includes('#تاک_شو') && !socialPost.includes('🗂 دسته‌بندی') && !socialPost.includes('توضیح تکمیلی انتشار') && !socialPost.includes('مواد و مصالح') && !socialPost.includes('رنگ‌آمیزی'), 'shared caption builder must include only approved archive fields and category-specific hashtags');
assert(socialPost.includes("blocks.join('\\n\\n')") && socialPost.includes('maxLength') && !socialPost.includes('slice(0, 4096)'), 'caption builder must keep real paragraph breaks and fit long descriptions without dropping required sections');
// Profile images must follow the same compressed, verified B2 upload path from the actual Profile tab.
assert(profileTabStart >= 0 && profileTabEnd > profileTabStart, 'the main Profile tab must remain independently testable');
assert(profileTab.includes('const [avatarFile, setAvatarFile] = useState<File | null>(null)') &&
  profileTab.includes('prepareProfileAvatar(file)') &&
  profileTab.includes("getCentralApiUrl('profile/avatar')") &&
  profileTab.includes("avatarToSave = String(uploadResult.avatar || '').trim()") &&
  profileTab.includes('reader.readAsDataURL(preparedFile)'),
  'Profile tab avatar saves must use compressed B2 media on Cloudflare and preserve the local/offline data-URL path');
assert(profileTab.includes("accept=\"image/jpeg,image/png,image/webp\"") && profileTab.includes('setAvatarFile(null)'),
  'Profile tab must restrict supported image formats and clear pending avatar uploads when cancelled');
assert(page.includes('reader.readAsDataURL(preparedFile)') &&
  page.includes('prepareProfileAvatar(file)') &&
  !page.includes('if (!usesCentralApi()) throw new Error(\'بارگذاری تصویر پروفایل به فضای مرکزی Cloudflare + B2 نیاز دارد.\')'),
  'the quick profile modal must keep local/offline avatar saving available while using B2 in central mode');

// Personal and official publishing are separate owner-controlled grants.
assert(page.includes("const canEditPostSettings = currentUser.isSuperAdmin === true || currentUser.role === 'admin' || currentUser.role === 'manager'") &&
  page.includes('{canEditPostSettings && shows.length === 1 && programCoverOptions.length > 1 && (') &&
  page.includes('{usesCentralApi() && canEditPostSettings && (') &&
  page.includes('const effectiveDestination = canPublishPersonal && canPublishOfficial') &&
  page.includes('canPublishSelectedDestination') && page.includes('disabled={!botConfig || !canPublishSelectedDestination || sending}') &&
  page.includes('? destination') && !page.includes('hasPrimaryBot ? \'official\' : destination'),
  page.includes("getApiFeatureUrl('api/social-bot/permissions'"), 'the UI must show only granted destinations, allow the owner to manage each user and not block server-shortened long captions');
assert(centralPublish.includes('hasSocialPublishPermission') && centralPublish.includes('if (!permitted)') &&
  centralPublish.includes('مجوز انتشار در کانال شخصی'), 'the central publishing API must independently require an explicit destination grant for non-owners');
const socialPermissionsRoute = read('src/app/api/central/v1/social-bot/permissions/route.ts');
const socialPermissionHelper = read('src/lib/social-publish-permissions.ts');
assert(socialPermissionsRoute.includes('if (!actor.isSuperAdmin)') && socialPermissionsRoute.includes("destination !== 'personal' && destination !== 'official'") &&
  socialPermissionsRoute.includes("role = 'admin'") && socialPermissionHelper.includes("account.role !== 'admin'") &&
  socialPermissionHelper.includes('if (destination === \'personal\') return true') && socialPermissionHelper.includes('social_publish_permissions_migrated_v1'),
  'only the original owner may grant or revoke personal/official publishing and existing official grants migrate once');
assert(socialConfig.includes('if (requestPrimary && !user.isSuperAdmin)') && socialConfig.includes('existing.is_primary === 1 && !user.isSuperAdmin'),
  'only the original owner may designate or remove the official organization bot');
assert(page.includes('data.canDesignatePrimary === true') && page.includes('data.canManagePublishPermissions === true') && page.includes('{canDesignatePrimary && (') && page.includes('توکن مستقل ربات رسمی سازمان') && page.includes('ذخیره توکن مستقل کانال رسمی') && page.includes('مدیریت مجوز انتشار کاربران'), 'the independent official organization-token form and per-user permission editor must follow authenticated server owner flags, not a stale client cache');
const migrationManifest = read('mini-services/api-service/migration-manifest.mjs');
const d1MigrationWorker = read('mini-services/d1-migration-worker/index.js');
assert(migrationManifest.includes("['social_publish_permissions', ['user_id', 'destination']]") && d1MigrationWorker.includes("'social_publish_permissions'") && api.includes('CREATE TABLE IF NOT EXISTS social_publish_permissions'), 'personal and official publishing grants must be included in the future VPS schema and data migration manifest');

// Social publishing security regression checks for immutable-owner destination grants.
// Social publishing must be a narrow ID-only proxy. The API owns role checks,
// credential decryption, destination selection, caption construction and audit.
assert(publish.includes("'/api/social-bot/publish'"));
assert(publish.includes('showNums'));
assert(!/token\s*:|chatId\s*:|imageUrl\s*:|videoUrl\s*:|text\s*:/.test(publish), 'browser proxy must not forward credentials or editable post content');
assert(api.includes('social_bot_credentials'));
assert(api.includes("['platform', 'token', 'chatId', 'isPrimary']") && api.includes("['platform', 'destination', 'showNums']"), 'configuration and publishing APIs must accept only their own field sets');
assert(api.includes("import { mediaStorage } from './media-storage.mjs'"));
const mediaStorageModule = read('mini-services/api-service/media-storage.mjs');
const b2StorageModule = read('mini-services/api-service/backblaze-b2-storage.mjs');
assert(mediaStorageModule.includes('createBackblazeB2Storage') && !mediaStorageModule.includes('node:fs')
  && !mediaStorageModule.includes('BANKRESANEH_STORAGE_ROOT'), 'API media storage must use B2 only and never access a user-selected local directory');
assert(!b2StorageModule.includes('100 GiB') && !b2StorageModule.includes('limitBytes')
  && !b2StorageModule.includes('skipQuotaCheck'), 'B2 uploads must not enforce a global storage quota');
assert(api.includes("mediaStorage.store('images'") && api.includes("mediaStorage.store('videos'") && api.includes("mediaStorage.store('backups'"), 'images, transcoded video and database backups use the B2 media adapter without a global size quota');
assert(api.includes("mediaStorage.store(mediaCategory") && api.includes("mediaStorage.manifest()"), 'genre attachments and migration checksums use the B2 media adapter');
assert(api.includes("pathname === '/api/media/backup-database'") && api.includes("VACUUM INTO"), 'manager backup must be a consistent SQLite snapshot');
assert(/['"]Accept-Ranges['"]:\s*['"]bytes['"]/.test(api) && api.includes('mediaStorage.readRange'), 'saved videos must support browser byte-range playback');
assert(api.includes("pathname === '/api/media/storage'") && api.includes("pathname === '/api/media/manifest'"), 'manager can explicitly inspect B2 usage and migration checksums');
assert(api.includes('social_official_publishers'));
assert(api.includes('social_publish_rate_limits') && api.includes('windowCount >= 5') && api.includes('dayCount >= 50')
  && api.includes('rate_limit_social_publish'), 'social publishing must be rate-limited per user and audited');
assert(api.includes('createCipheriv') && api.includes('createDecipheriv'));
assert(api.includes("createHash('sha256').update(token, 'utf8')") && api.includes('token_fingerprint') && api.includes('duplicateToken'), 'a bot token cannot be reused across accounts or as a personal copy of the official bot');
assert(api.includes('getSocialEncryptionKey'));
assert(api.includes("SELECT platform, chat_id, is_primary, updated_at FROM social_bot_credentials WHERE user_id = ?")
  && api.includes("tokenStoredEncrypted: true"), 'browser receives bot metadata only; plaintext tokens never return from the API');
assert(api.includes("requestPrimary && user.role !== 'manager'"), 'only the manager may configure the official bot');
assert(api.includes("getChat?chat_id=") && api.includes("getChatMember?chat_id=")
  && api.includes("member.result?.can_post_messages === false"), 'bot destination and posting rights must be verified before saving');
assert(api.includes('SELECT num, name, category, country, source, release_year, style, size, viewers, effects, layout, elements, materials, colors, lighting, summary, descriptionFa, operational_capacity, format, socialPost, imdb, wikipedia, youtube, tags, videos, program_images, images, decor_included, image_key, image_updated_at, image_data, image_mime, image_source FROM shows WHERE num IN (')
  && api.includes('normalizeStoredImageRef') && api.includes("source: 'image_key'")
  && api.includes('Caption is composed only from persisted archive fields'), 'published text and media must be rebuilt from saved archive fields, including production year and canonical media key');
assert(api.includes('buildArchiveSocialCaption') && api.includes('operational_capacity') && api.includes('captionLimit'), 'caption must include archive fields and use a platform-aware readable length');
assert(api.includes('if (!imageBytes && show.image_data?.length > 0)') && api.includes("coverSource = 'legacy-image-data'") && api.includes('saved programme artwork could not be loaded; no-image fallback refused'), 'legacy binary artwork remains a fallback, but broken saved programme images stop publication rather than silently using the no-image cover');
assert(page.includes('const effectiveDestination = canPublishPersonal && canPublishOfficial') && page.includes('destination: effectiveDestination') && page.includes('disabled={!hasPersonalBot}'), 'direct publishing must select only a destination explicitly granted by the owner and available for the selected platform');
assert(api.includes("if (rows.length === 1 && !hasImage)") &&
  api.includes('single-program branded cover missing; text-only fallback refused') &&
  api.includes("method=' + methodName + '; image=' + hasImage + '; coverSource=' + coverSource + '; video=' + hasVideo"),
  'a single-program post must never silently degrade to text-only and its sent media method must be audited');
assert(api.includes("platform === 'bale' ? 4096"), 'Bale must use its long single-post caption budget');
assert(page.includes("localStorage.removeItem('bankresaneh_bot_config_v1')"), 'legacy browser-stored bot tokens must be purged');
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


assert(!centralPublish.includes('report_logo_media') && centralPublish.includes("loadStaticAsset('/client-logo-white.png', 'image/png', baseUrl)") && centralPublish.includes('const orgLogo = orgMark.dataUrl'), 'central Cloudflare publishing must use the official organization asset, not the report-export logo');
assert(centralPublish.includes('category: row.category') && centralPublish.includes('releaseYear: row.release_year') && centralPublish.includes('descriptionFa, format, operational_capacity'), 'central Cloudflare captions must derive category hashtags and production year from saved programme data');
const pngTrim = read('src/lib/trim-transparent-png.ts');
assert(pngTrim.includes('new DecompressionStream(\'deflate\')') && pngTrim.includes('new CompressionStream(\'deflate\')') && pngTrim.includes('if (pixels[(y * width + x) * 4 + 3] > 8)'), 'central publisher must physically crop transparent PNG pixels before laying out logos');
assert(centralPublish.includes('left: Math.round(width * 0.0073)') && centralPublish.includes('right: Math.round(width * 0.0073)') && centralPublish.includes('top: Math.round(height * 0.013)') && centralPublish.includes('bottom: Math.round(height * 0.013)') && centralPublish.includes("'px solid #D6AE52'") && centralPublish.includes('bottom: Math.round(18 * scale)') && centralPublish.includes('gap: 0') && centralPublish.includes('marginLeft: 0') && centralPublish.includes('appLogoWidth') && centralPublish.includes('orgLogoWidth') && centralPublish.includes('trimTransparentPngDataUrl') && centralPublish.includes("objectFit: 'contain'"), 'central publish cover must keep the gold frame proportional in both orientations and place two undistorted official logos directly together');
assert(centralPublish.includes('? { width: 360, height: 640 }') && centralPublish.includes('? { width: 288, height: 512 }'), 'portrait cover publishing must start with a low-cost 360x640 render and use a 288x512 fallback while preserving 9:16');
assert(centralPublish.includes('getTrimmedBrandedLogos') && centralPublish.includes('brandedLogoTrimCache'), 'transparent official logo cropping must be cached across warm Worker invocations');
assert(!centralPublish.includes("filter: 'blur(26px) brightness(0.62)'"), 'cover rendering must avoid the duplicated blurred artwork layer');
assert(!centralPublish.includes("new TextDecoder().decode(bytes).includes('bankresaneh-social-v1')"), 'video validation must not decode the entire MP4 into a UTF-16 string');
assert(centralPublish.includes('containsByteSequence(bytes, marker)'), 'MP4 branding marker validation must scan bytes in linear time without allocating a full video string');
assert(centralPublish.includes('const markAuditStage = async') && centralPublish.includes("method=sendPhoto") && centralPublish.includes("method=sendMediaGroup"), 'Bale publish attempts must persist the last processing stage and media dimensions before sending');
assert(centralPublish.includes("coverOrientation === 'portrait' ? 90000 : 60000") && centralPublish.includes("image_resolution=' + coverResolution"), 'portrait sendPhoto receives a longer timeout and failures record final image resolution and byte size');
assert(!centralPublish.includes('rgba(0,0,0,0.46)'), 'central publish cover must not darken the full-brightness programme photo');
assert(videoClient.includes("image.src = '/client-logo-white.png'") && videoClient.includes('async function loadOrganizationLogo()') && !videoClient.includes('CLIENT_BRANDING.logoWhitePath') && !videoClient.includes('CLIENT_BRANDING.logoColorPath'), 'social-video branding must use the exact same fixed organization logo asset as the still cover');
assert(!videoClient.includes("from '@/lib/social-cover'") && videoClient.includes('Video-only branding: trim transparent source margins and join visible marks edge-to-edge') && videoClient.includes('function getVisibleLogoBounds(logo: HTMLImageElement)') && videoClient.includes('const opticalOverlap = 0') && videoClient.includes('left + appWidth'), 'social video must trim source padding and position visible logos edge-to-edge at bottom centre');
assert(videoClient.includes('overlay=x=0:y=0:shortest=1:format=auto[v]'), 'video logo strip is already positioned at the bottom of its transparent full-frame canvas');
assert(cover.includes('function drawOfficialPublishLockup(') && cover.includes('function getVisibleLogoBounds(logo: HTMLImageElement)') && cover.includes('const opticalOverlap = 0') && cover.includes('const totalWidth = appWidth + orgWidth') && cover.includes('drawOfficialPublishLockup(ctx, appLogo, organizationLogo, width, height)') && cover.includes('drawOfficialPublishLockup(ctx, appLogo, organizationLogo, W, H)'), 'browser still cover must crop transparent logo margins and place the visible marks directly together');

const configGetStart = socialConfig.indexOf('export async function GET');
const configGetEnd = socialConfig.indexOf('export async function POST', configGetStart);
const configGet = socialConfig.slice(configGetStart, configGetEnd);
assert(configGetStart >= 0 && configGetEnd > configGetStart, 'central social bot configuration must expose the GET endpoint used by the publish UI');
assert(configGet.includes('social_publish_permissions') && configGet.includes('user.isSuperAdmin') && configGet.includes('canPublishOfficial') && configGet.includes('canPublishPersonal'), 'personal and official destination access must come from explicit owner-managed grants, with owner bypass only');
assert(configGet.includes('WHERE user_id = ? ORDER BY platform') && configGet.includes('FROM social_official_bot_credentials'), 'configuration lookup must return the caller saved bot and authorised primary bot separately');
assert(configGet.includes('canDesignatePrimary') && configGet.includes('canManagePublishPermissions') && configGet.includes('eligibleUsers') && configGet.includes('publisherPermissions'), 'only the immutable owner receives all-user publishing permission controls');
assert(!configGet.includes('token_ciphertext') && !configGet.includes('token_iv') && !configGet.includes('token_auth_tag'), 'configuration GET must never return encrypted bot credentials');


const activityRoute = read('src/app/api/central/v1/activity/route.ts');
const centralAuthChallenge = read('src/app/api/central/v1/auth/challenge/route.ts');
const centralAuthLogin = read('src/app/api/central/v1/auth/login/route.ts');
const centralAuthMe = read('src/app/api/central/v1/auth/me/route.ts');
const centralShowsRoute = read('src/app/api/central/v1/shows/route.ts');
const centralFavoritesRoute = read('src/app/api/central/v1/favorites/route.ts');
const analyticsRoute = read('src/app/api/central/v1/analytics/report/route.ts');
const activityExport = read('src/lib/activity-report-export.ts');
const mediaRoute = read('src/app/api/central/v1/media/route.ts');
const mediaImportRoute = read('src/app/api/central/v1/media/import-image/route.ts');
const socialPublishRoute = read('src/app/api/central/v1/social-bot/publish/route.tsx');
const reportSettingsRoute = read('src/app/api/central/v1/settings/report/route.ts');
assert(!pdfFile.includes('متن انتشار') && !pdfClient.includes('متن انتشار') &&
  !pdfFile.includes('show.socialPost') && !pdfClient.includes('show.socialPost'),
  'archive PDF must never include the social-media publication caption or a publication-text section');
assert(centralPublish.includes("import { buildProgramPostText, buildSocialPublishCaption, SOCIAL_MEDIA_CAPTION_LIMIT, TELEGRAM_MESSAGE_LIMIT } from '@/lib/social-post-text'") &&
  centralPublish.includes('buildProgramPostText({') && centralPublish.includes('socialPost: row.socialPost') &&
  page.includes("getCentralApiUrl('social-bot/publish')"),
  'removing publication captions from archive PDFs must not remove the Cloudflare D1 social publishing pipeline');
assert(activityRoute.includes('FROM users u WHERE EXISTS (SELECT 1 FROM activity_log a WHERE a.user_id = u.id') &&
  activityRoute.includes('activityVisibility') && !activityRoute.includes('SELECT DISTINCT a.user_id AS userId'),
  'activity user filter metadata must use indexed per-user existence checks, not a full DISTINCT scan of activity history');
assert(activityRoute.includes('pageSize + 1') && activityRoute.includes('hasMore') &&
  !activityRoute.includes('SELECT COUNT(*) AS total FROM activity_log') &&
  activityRoute.includes('a.created_at >= ?') && activityRoute.includes('a.action = ?') &&
  activityRoute.includes('a.user_id = ?') && activityRoute.includes('a.details LIKE ?'),
  'activity log API must use read-budget-safe hasMore pagination while preserving server-side filters');
assert(centralAuthChallenge.includes('CENTRAL_AUTH_UNAVAILABLE') && centralAuthLogin.includes('CENTRAL_AUTH_UNAVAILABLE') &&
  centralAuthMe.includes('CENTRAL_SESSION_UNAVAILABLE'),
  'temporary D1/auth failures must return retryable 503 responses without being mistaken for invalid credentials');
assert(centralShowsRoute.includes('CENTRAL_ARCHIVE_UNAVAILABLE') &&
  centralFavoritesRoute.includes('CENTRAL_FAVORITES_UNAVAILABLE'),
  'archive and saved-programme reads must return retryable 503 responses when central D1/auth queries fail');
assert(centralShowsRoute.includes('limit + 1') && centralShowsRoute.includes('pagination: { page, limit, hasMore }') &&
  !centralShowsRoute.includes('SELECT COUNT(*) AS total FROM shows'),
  'central archive pagination must not count the full shows table on every page request');
assert(analyticsRoute.includes('activeUsers') && analyticsRoute.includes('excelExports') &&
  analyticsRoute.includes('actionsByType') && analyticsRoute.includes('categoryDistribution') &&
  analyticsRoute.includes('decorStats') && analyticsRoute.includes('dailyEvents') && analyticsRoute.includes('failedEvents') && analyticsRoute.includes('cancelledEvents'),
  'management analytics must expose active users, export formats, action mix, categories, decor health and daily events');
assert(page.includes('function SettingsReportTab') && page.includes('handleAnalyticsExport') &&
  page.includes('گزارش-فعالیت-و-تحلیل.xlsx') && page.includes('گزارش-فعالیت-و-تحلیل.pdf'),
  'analytics dashboard must provide independent PDF and Excel exports');
assert(page.includes('function SettingsActivityTab') && page.includes('api.getActivityPage') &&
  page.includes('actionFilter') && page.includes('userFilter') && page.includes('fromDate') &&
  page.includes('toDate') && page.includes('hasMore') && page.includes('صفحه بعد') && page.includes('handleExport'),
  'activity log UI must provide server-side filters, hasMore pagination and exports without a full-table count');
assert(mediaRoute.includes('upload_failed') && mediaRoute.includes('upload_cancelled') &&
  mediaRoute.includes('delete_failed') && mediaImportRoute.includes('upload_failed') &&
  mediaImportRoute.includes('upload_cancelled'),
  'failed and cancelled B2 upload/import operations and failed media deletions must be written to the audit log');
assert(socialPublishRoute.includes('publish_social_post_failed') &&
  socialPublishRoute.includes('publish_social_post_attempt') &&
  socialPublishRoute.includes('publish_social_post_cancelled') &&
  socialPublishRoute.includes('publish_social_post'),
  'social publishing audit must preserve attempt, success and failure outcomes');
assert(page.includes('const statusFor = (log: any)') && page.includes('status: statusFor(log)') &&
  page.includes('upload_cancelled') && page.includes('publish_social_post_failed') && page.includes('publish_social_post_cancelled'),
  'activity log must display and export recorded operation outcomes without inventing statuses');

assert(reportSettingsRoute.includes('analyticsTitle') && reportSettingsRoute.includes('analyticsSubtitle') &&
  reportSettingsRoute.includes('activityTitle') && reportSettingsRoute.includes('activitySubtitle'),
  'analytics and activity report models must persist independent PDF titles and subtitles');
assert(page.includes('settings.analyticsTitle') && page.includes('settings.activityTitle') &&
  page.includes('activitySubtitle +') && page.includes('analyticsSubtitle +'),
  'each report model must use its own persisted PDF title and subtitle');

assert(activityExport.includes('exportRowsToExcel') && activityExport.includes('exportRowsToPdf') &&
  activityExport.includes('@digicole/pdfmake-rtl') && activityExport.includes('exceljs'),
  'activity and analytics exports must use real XLSX and Persian RTL PDF generation');

// Main/QA integration safeguards: explicit env, backup and checksum-gated B2 migration.
const b2MigrationWorkflow = read('.github/workflows/b2-selected-media-migration.yml');
const b2ManifestExporter = read('scripts/export-b2-media-manifest.mjs');
assert(b2MigrationWorkflow.includes("if: github.ref == 'refs/heads/main'") && b2MigrationWorkflow.includes('default: dry-run') && b2MigrationWorkflow.includes('b2-production-migration'), 'production B2 media copy must be manually dispatched from Main and protected by its dedicated environment');
assert(b2MigrationWorkflow.includes('B2_SOURCE_BUCKET: bankresaneh-media-test') && b2MigrationWorkflow.includes('B2_DESTINATION_BUCKET: bankresaneh-media-prod') && b2MigrationWorkflow.includes('--database bankresaneh-central') && b2MigrationWorkflow.includes('--database bankresaneh-central-qa') && b2MigrationWorkflow.includes('--referenced-only') && b2MigrationWorkflow.includes('filter-b2-media-manifest.mjs') && b2MigrationWorkflow.includes('--supplement-manifest tool-results/b2-media-manifest-qa-missing.json') && !b2MigrationWorkflow.includes('--object-id 61153a46-2af6-460c-ae85-1c376cc86e82'), 'B2 migration must dynamically include every QA-referenced object missing from Main and must not hardcode a single supplement');
assert(b2MigrationWorkflow.includes('B2_MIGRATION_CONFIRM: copy-missing-only') && b2MigrationWorkflow.includes('B2_MIGRATION_ALLOW_NON_ATOMIC_CREATE: YES') && b2MigrationWorkflow.includes('--apply'), 'B2 writes must require both explicit no-overwrite migration acknowledgements');
assert(b2ManifestExporter.includes('--show-nums') && b2ManifestExporter.includes('--referenced-only') && b2ManifestExporter.includes('json_each(s.images)') && b2ManifestExporter.includes('json_each(s.program_images)') && b2ManifestExporter.includes('FROM users WHERE avatar LIKE') && b2ManifestExporter.includes('FROM genre_files WHERE media_id') && b2ManifestExporter.includes('FROM media_attributions'), 'B2 manifest export must include exact D1 references from programme images, profile avatars, genre files and media attributions');
for (const secret of ['B2_KEY_ID','B2_APPLICATION_KEY','BANKRESANEH_AUTH_PEPPER','BANKRESANEH_SOCIAL_ENCRYPTION_KEY','BANKRESANEH_AI_ENCRYPTION_KEY','TAVILY_API_KEY','TAVILY_DECOR_API_KEY','TAVILY_SEARCH_API_KEY','SERPER_API_KEY','FIRECRAWL_API_KEY','DEEPSEEK_TEXT_API_KEY','DEEPSEEK_VISION_API_KEY']) assert(cloudflareWorkflow.includes(secret), `Main deployment must block until required production secret ${secret} exists`);
assert(cloudflareWorkflow.includes("github.event_name == 'workflow_dispatch' && inputs.deploy_main == true"), 'Main Worker deployment and migrations must require an explicit manual dispatch approval');
assert(cloudflareWorkflow.includes('inputs.confirm_main_d1_backup == true') && cloudflareWorkflow.includes('inputs.confirm_main_media_copy == true'), 'Main deployment must require explicit D1 backup and B2 checksum-copy confirmations');
assert(cloudflareWorkflow.includes('bankresaneh-central-qa') && cloudflareWorkflow.includes('bankresaneh-central'), 'QA and Main D1 targets must remain distinct in deployment workflow');
const qaDeployWorkflow = read('.github/workflows/deploy-central-qa.yml');
assert(!cloudflareWorkflow.includes('refs/heads/fix/qa-reports-users-activity-2026-12-09') && !cloudflareWorkflow.includes("github.ref != 'refs/heads/main' && steps.config.outputs.ready == 'true'"), 'Cloudflare Preview must never deploy QA; the dedicated QA workflow owns the QA Worker');
assert(cloudflareWorkflow.includes('bunx wrangler deploy --config wrangler.jsonc') && !cloudflareWorkflow.includes('wrangler deploy --env=\"\"'), 'Main Worker must deploy through the root Wrangler environment without an empty env selector');
assert(qaDeployWorkflow.includes('wrangler secret list --env qa --config wrangler.jsonc') && qaDeployWorkflow.includes('wrangler d1 migrations apply bankresaneh-central-qa --env qa --remote --config wrangler.jsonc') && qaDeployWorkflow.includes('wrangler deploy --env qa --config wrangler.jsonc'), 'QA secrets, migrations and deployment must explicitly target env.qa');

const centralSocialSettings = read('src/app/api/central/v1/settings/social-publishing/route.ts');
assert(centralSocialSettings.includes("user.role !== 'manager' && !hasCentralPermission(user, 'manage_settings')") &&
  centralSocialSettings.includes("setting_key = 'social_publishing'") &&
  centralSocialSettings.includes('publicUrl') && centralSocialSettings.includes('signatureLinkLabel'),
  'only the manager or a user with manage_settings may change the shared public URL and social signature');
assert(page.includes('لینک و امضای انتهای پست') && page.includes('ذخیره لینک و امضای انتشار') &&
  page.includes("api/central/v1/settings/social-publishing"),
  'the manager must be able to edit and preview the public link and signature from social bot settings');
assert(centralPublish.includes("fetchDirectImageOnEdge(value, 6000)") &&
  centralPublish.includes('candidateRows') && centralPublish.includes('.slice(0, 4)') &&
  centralPublish.includes("parse_mode: 'HTML'") && centralPublish.includes('linkedCaption.markdown') && centralPublish.includes("platform === 'telegram' ? linkedCaption.html : linkedCaption.markdown"),
  'social publication must bound stale artwork resolution and send a clickable platform-native link in photo, video and text captions (Telegram HTML; Bale Markdown)');
assert(centralPublish.includes("platform === 'telegram' ? { supports_streaming: true } : {}"), 'Bale media albums must not receive the Telegram-only supports_streaming option');
const decorTextOptimizer = read('src/app/api/central/v1/optimize-decor-text/route.ts');
const socialConfigPost = socialConfig.slice(socialConfig.indexOf('export async function POST'));
assert(socialConfig.includes('readSocialBotSettingsLocked') && socialConfig.includes('writeSocialBotSettingsLocked') && socialConfig.includes('settingsLocked'), 'social bot configuration lock state must be stored and returned by the central API');
assert(socialConfigPost.includes('input.lockSettings') && socialConfigPost.includes('!user.isSuperAdmin') && socialConfigPost.includes('settingsLocked && !user.isSuperAdmin') && socialConfigPost.includes('return fail(\'تغییر تنظیمات ربات‌ها توسط مدیر قفل شده است\', 423)'), 'only the manager can change the lock, and a locked configuration rejects other accounts at the API boundary');
assert(socialConfig.includes('if (settingsLocked && !user.isSuperAdmin) return fail(\'تغییر تنظیمات ربات‌ها توسط مدیر قفل شده است\', 423)'), 'locked configuration cannot be removed by another account');
assert(page.includes('handleToggleSocialBotSettingsLock') && page.includes('قفل تغییر تنظیمات ربات‌ها') && page.includes('disabled={settingsLocked && !canDesignatePrimary}'), 'the manager receives a lock toggle and other users cannot edit or clear bot settings while the lock is active');

assert(socialConfigPost.includes('if (!token)') && socialConfigPost.includes('decryptSocialToken(existing.token_ciphertext') &&
  socialConfigPost.includes('socialTokenFingerprint(token)'), 'saved personal bot credentials may be safely reused server-side when changing personal channel details; tokens remain hidden from the browser');
assert(socialConfigPost.includes("input.destination === 'official'") && socialConfigPost.includes('social_official_bot_credentials') && socialConfigPost.includes("destination: 'official'"), 'the owner must save an independent encrypted official bot token and channel, separate from personal credentials');
assert(centralPublish.includes('FROM social_official_bot_credentials') && centralPublish.includes('FROM social_bot_credentials WHERE user_id = ? AND platform = ? AND is_primary = 0'), 'official publishing must use the dedicated organisation credential while personal publishing remains user-scoped');
assert(page.includes('توکن مستقل ربات رسمی سازمان') && page.includes('destination: \'official\'') && page.includes('ذخیره توکن مستقل کانال رسمی'), 'the owner UI must expose a separate official token input and save action');
assert(centralPublish.includes('const bodyBudget = Math.max(180, captionLimit - signatureLength - 8)') &&
  centralPublish.includes('buildSocialPostForRow(row, bodyBudget)') &&
  centralPublish.includes('پس از کوتاه‌سازی ایمن') &&
  !centralPublish.includes('متن کوتاه یا چندپیامی ارسال نشد'),
  'single-programme photo captions must be shortened before sending to the 1,024-character platform limit rather than rejected at 1,096 characters');
assert(page.includes('(!token && !hasSavedConfig)') &&
  page.includes('توکن مالک یا ربات رسمی سازمان از شما درخواست نمی‌شود') &&
  page.includes('برای استفاده از توکن ذخیره‌شده خالی بگذارید'),
  'a viewer can use only their own personal bot, and a previously saved credential can be reused without exposing or re-entering the token');
assert(decorTextOptimizer.includes('همان استاندارد ویرایشی مسیر بهینه‌سازی توضیحات برنامه را اجرا کن') &&
  decorTextOptimizer.includes('متن کامل و چندبندیِ منسجم و جزئی‌تر باقی بماند'),
  'decor full-text optimization must follow the programme-description editor standard without collapsing the full text into a short summary');
assert(page.includes('setSignatureSettingsReady(true);') &&
  page.includes('setPublishPublicUrl(window.location.origin);'),
  'the publish-signature settings save action must not remain disabled after a recoverable settings-read failure');

console.log('PASS release role, password, image-card, PDF-photo exclusion, branding, encrypted social credentials, role-gated archive publishing, and audit policy checks.');
