import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const [page, api, optimizer, media, imageImport, avatar, logo, settings, edgeImageFetch] = await Promise.all([
  read('src/app/page.tsx'),
  read('src/lib/api.ts'),
  read('src/lib/media-optimization-client.ts'),
  read('src/app/api/central/v1/media/route.ts'),
  read('src/app/api/central/v1/media/import-image/route.ts'),
  read('src/app/api/central/v1/profile/avatar/route.ts'),
  read('src/app/api/central/v1/settings/logo/route.ts'),
  read('src/app/api/central/v1/settings/media-optimization/route.ts'),
  read('src/lib/edge-image-fetch.ts'),
]);

function contains(source, fragment, message) {
  assert.ok(source.includes(fragment), message);
}

// Program image/video upload: one shared optimizer before the authenticated
// same-origin upload route; social clips retain their already-branded output.
contains(api, 'const storedFile = category === \'social-videos\' ? file : await api.prepareCentralMediaFile(file)', 'program image/video uploads must use the shared optimizer');
contains(api, "centralRequest<{ success: boolean; id: string; mediaUrl: string; mimeType: string; size: number; sha256: string }>('/media'", 'program media must use the central media route');
contains(media, "category === 'images' ? 'image/webp' : ['videos', 'social-videos'].includes(category) ? 'video/mp4' : null", 'media ingress must enforce optimized MIME by category');
contains(media, 'hasOptimizedSignature(bytes, mime)', 'media ingress must validate actual WebP/MP4 signatures');
contains(media, "containsByteSequence(bytes, new TextEncoder().encode('bankresaneh-social-v1'))", 'social clip bypass must require the official branding marker');
contains(media, 'مسیر بارگذاری مستقیم B2 برای تصویر و ویدئو غیرفعال است', 'direct B2 uploads must be disabled while optimization is enabled');

// Gallery file import and external URL import both pass through the same
// optimizer; URL preparation is transient and never stored as an original.
contains(api, 'const storedFile = await api.prepareCentralMediaFile(file)', 'uploaded gallery images must use the shared optimizer');
contains(api, 'async importCentralImageFromUrl(', 'external image import must have a dedicated optimization-aware path');
contains(api, 'async function normalizeImageFileForOptimization(file: File)', 'external image imports must normalize CDN MIME aliases and inspect image signatures before optimization');
contains(api, "file.type === 'application/octet-stream'", 'generic CDN content types must be sniffed instead of being rejected before image optimization');
contains(api, 'header[0] === 0xff && header[1] === 0xd8', 'JPEG files served as image/jpg or octet-stream must be recognized from their binary signature');
contains(edgeImageFetch, "mime === 'application/octet-stream'", 'generic CDN MIME must trigger binary image-signature validation at the edge');
contains(edgeImageFetch, 'looksLikeImage(bytes)', 'edge image fetch must reject generic binary responses that are not real image files');
contains(api, "blob.type !== 'application/octet-stream'", 'prepare-only image responses with generic MIME may proceed to binary signature validation');
contains(api, 'body: JSON.stringify({ url, prepareOnly: true })', 'external source bytes must be fetched transiently before browser optimization');
contains(imageImport, 'if (prepareOnly)', 'image import route must have a transient prepare-only mode');
contains(imageImport, "optimizationEnabled && mime !== 'image/webp'", 'only optimized WebP may enter permanent gallery storage when enabled');

// Avatar and report-logo flows must use the same setting-controlled client
// preparation, while their server endpoints reject raw originals.
contains(page, 'api.prepareCentralMediaFile(avatarFile)', 'profile avatar must use the shared optimizer');
contains(page, 'api.importCentralImageFile(sourceFile)', 'Data URL programme covers in Cloudflare preview must be stored through central D1/B2 rather than the legacy local image route');
contains(page, 'api.prepareCentralMediaFile(file)', 'report logo must use the shared optimizer');
contains(page, "getCentralApiUrl('profile/avatar')", 'profile avatar must upload through the central endpoint');
contains(page, "getCentralApiUrl('settings/logo')", 'report logo must upload through the central endpoint');
contains(avatar, "optimizationEnabled && mime !== 'image/webp'", 'avatar endpoint must reject original formats when optimization is enabled');
contains(logo, "optimizationEnabled && mime !== 'image/webp'", 'report logo endpoint must reject original formats when optimization is enabled');

// Toggle contract: disabled by default, all authenticated roles may read,
// only manager/settings-authorized admin may write, and every change is audited.
contains(settings, 'enabled: false', 'optimization must remain disabled by default');
contains(settings, "if (user.role !== 'manager' && !hasCentralPermission(user, 'manage_settings'))", 'only manager or settings-authorized admin may change optimization');
contains(settings, 'updated_by=excluded.updated_by', 'optimization changes must record the actor');
contains(settings, 'update_media_optimization', 'optimization changes must create an activity audit entry');
contains(optimizer, 'if (!enabled) return file', 'disabled mode must preserve the exact source file');
contains(optimizer, "metrics.psnr < 40", 'static image optimization must retain the high-quality PSNR threshold');
contains(optimizer, 'const maxDimension = 512', 'image quality validation must avoid excessive CPU use on mobile browsers');
contains(optimizer, '[1, 0.995, 0.99, 0.985, 0.98, 0.96]', 'image optimization must try near-lossless quality before lower quality levels');
contains(optimizer, "if (mime === 'image/webp') return fileWithType(file", 'already optimized WebP must not be repeatedly re-encoded');
contains(optimizer, 'ssim < 0.96', 'video optimization must retain the minimum SSIM threshold');

console.log('PASS: all central media upload paths are wired through the optional optimized-only pipeline.');
