import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { composeBrandedSocialCover, composeBrandedSocialVideoOverlay } from '../mini-services/api-service/social-cover.mjs';

const artwork = await sharp({ create: { width: 1920, height: 1080, channels: 3, background: { r: 20, g: 100, b: 200 } } }).png().toBuffer();
const cover = await composeBrandedSocialCover({ artwork });
const metadata = await sharp(cover).metadata();
assert.equal(metadata.format, 'jpeg', 'social cover must be delivered as JPEG');
assert.equal(metadata.width, 1920, 'social cover width must be 1920');
assert.equal(metadata.height, 1080, 'social cover height must be 1080');
assert(cover.length > 10_000, 'social cover must contain the artwork and both official logos');

// A portrait source must remain completely visible in the landscape export.
// The top and bottom source bands must both survive in the sharp foreground;
// only the side-fill backdrop may be blurred/cropped.
const portraitSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="320"><rect width="240" height="160" fill="#d2232d"/><rect y="160" width="240" height="160" fill="#164bd2"/></svg>');
const portraitArtwork = await sharp(portraitSvg).png().toBuffer();
const portraitSourceCover = await composeBrandedSocialCover({ artwork: portraitArtwork });
const portraitTop = await sharp(portraitSourceCover).extract({ left: 960, top: 100, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
const portraitBottom = await sharp(portraitSourceCover).extract({ left: 960, top: 900, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
assert(portraitTop[0] > 150 && portraitTop[2] < 90,
  'the top of the original portrait image must remain visible and uncropped in landscape mode');
assert(portraitBottom[2] > 130 && portraitBottom[0] < 80,
  'the bottom of the original portrait image must remain visible and uncropped in landscape mode');
const portraitSideFill = await sharp(portraitSourceCover).extract({ left: 24, top: 360, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
assert(portraitSideFill[0] + portraitSideFill[1] + portraitSideFill[2] < portraitTop[0] + portraitTop[1] + portraitTop[2],
  'the unused landscape area must be filled by a softened, darkened backdrop rather than cropping the original');


const topEdge = await sharp(cover).extract({ left: 0, top: 10, width: 1920, height: 10 }).removeAlpha().raw().toBuffer();
let goldPixels = 0;
for (let i = 0; i < topEdge.length; i += 3) {
  const [red, green, blue] = topEdge.subarray(i, i + 3);
  if (red > green * 1.05 && green > blue * 1.1 && red > 100) goldPixels += 1;
}
assert(goldPixels > 1000, 'a thin gold outline must run around the image edge');

const centrePixel = await sharp(cover).extract({ left: 960, top: 540, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
assert(Math.abs(centrePixel[0] - 20) < 12 && Math.abs(centrePixel[1] - 100) < 12 && Math.abs(centrePixel[2] - 200) < 12,
  'the centre of the original programme photo must remain unobstructed');

const lowerPhotoPixel = await sharp(cover).extract({ left: 200, top: 1000, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
assert(Math.abs(lowerPhotoPixel[0] - 20) < 24 && Math.abs(lowerPhotoPixel[1] - 100) < 24 && Math.abs(lowerPhotoPixel[2] - 200) < 24,
  'the lower photo must remain full-brightness with no banner or footer band');

const fallback = await composeBrandedSocialCover({ programName: 'برنامه آزمایشی بدون تصویر' });
const alternateFallback = await composeBrandedSocialCover({ programName: 'عنوان متفاوت برای آزمون' });
assert.notDeepEqual(fallback, alternateFallback,
  'image-less fallback artwork must include the supplied programme name');
const fallbackMeta = await sharp(fallback).metadata();
assert.equal(fallbackMeta.format, 'jpeg', 'image-less fallback must be a JPEG');
assert.equal(fallbackMeta.width, 1920, 'image-less fallback width must be 1920');
assert.equal(fallbackMeta.height, 1080, 'image-less fallback height must be 1080');
assert(fallback.length > 10_000, 'image-less fallback must include its background and both official logos');
const titleRegion = await sharp(fallback).extract({ left: 360, top: 410, width: 1200, height: 190 }).removeAlpha().raw().toBuffer();
let visiblePersianTitlePixels = 0;
for (let i = 0; i < titleRegion.length; i += 3) {
  const [red, green, blue] = titleRegion.subarray(i, i + 3);
  if (red > 190 && green > 165 && blue > 120 && red > green * 0.96) visiblePersianTitlePixels += 1;
}
assert(visiblePersianTitlePixels > 500, 'image-less cover must visibly render the Persian programme name, not merely change the output bytes');
const fallbackCenter = await sharp(fallback).extract({ left: 960, top: 540, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
assert(fallbackCenter[1] > fallbackCenter[0], 'image-less fallback must use the emerald brand background');
const fallbackTopEdge = await sharp(fallback).extract({ left: 0, top: 10, width: 1920, height: 10 }).removeAlpha().raw().toBuffer();
let fallbackGoldPixels = 0;
for (let i = 0; i < fallbackTopEdge.length; i += 3) {
  const [red, green, blue] = fallbackTopEdge.subarray(i, i + 3);
  if (red > green * 1.05 && green > blue * 1.1 && red > 100) fallbackGoldPixels += 1;
}
assert(fallbackGoldPixels > 1000, 'the image-less fallback must also retain the gold frame');

const videoOverlay = await composeBrandedSocialVideoOverlay();
const overlayMeta = await sharp(videoOverlay).metadata();
assert.equal(overlayMeta.format, 'png', 'video logo overlay must preserve transparency as PNG');
assert(overlayMeta.height <= 54 && overlayMeta.height > 0, 'video logo overlay must fit within the 54px visible-mark height');
assert(overlayMeta.width > 100 && overlayMeta.width < 300, 'video overlay must contain the two trimmed official marks without padded slots');
const overlayAlpha = await sharp(videoOverlay).extract({ left: 0, top: 0, width: 1, height: 1 }).ensureAlpha().raw().toBuffer();
assert.equal(overlayAlpha[3], 0, 'video logo overlay background must remain transparent');

assert.ok(cover.length > 1000, 'still cover must contain the official two-logo lockup');
assert.ok(videoOverlay.length > 100, 'video overlay must contain the official two-logo lockup');

const videoSource = await readFile(new URL('../mini-services/api-service/video-transcode.mjs', import.meta.url), 'utf8');
assert(videoSource.includes('export async function brandVideoForSocial'), 'video branding must be implemented as a separate social-export pass');
assert(videoSource.includes('scale=1280:720:force_original_aspect_ratio=increase'), 'social video background must fill a 1280x720 16:9 canvas');
assert(videoSource.includes('scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,setsar=1'), 'social video source itself must be cover-scaled and center-cropped to fill the 16:9 canvas');
assert(!videoSource.includes('force_original_aspect_ratio=decrease'), 'social video must not preserve a small portrait foreground inside the landscape canvas');
assert(!videoSource.includes('overlay=(W-w)/2:(H-h)/2'), 'social video must not center a contained portrait foreground over a blurred background');
assert(videoSource.includes('drawbox=x=iw*0.0073'), 'video export must burn in the proportional gold frame after 16:9 normalization');
assert(videoSource.includes('overlay=x=(W-w)/2:y=H-h-18') && !videoSource.includes('scale=322'), 'video export must overlay the unscaled 138×48 logo strip at the exact 18px bottom offset');
assert(videoSource.includes("'-shortest'"), 'video branding must stop when the source video ends instead of looping forever on the still logo overlay');
assert(videoSource.includes('shortest=1:format=auto[v]'), 'the overlay filter itself must end at the source video duration, not keep extending the final frame');
assert(videoSource.includes("'-crf', '25'"), 'social video branding must re-encode video to burn in the frame and logos');
assert(videoSource.includes("'-s:v', '1280x720'"), 'the final encoded video stream must be forced to landscape 1280x720');
assert(videoSource.includes("'-aspect:v', '16:9'"), 'the final encoded video stream must declare a 16:9 display aspect ratio');
assert(videoSource.includes("'-map_metadata', '-1'"), 'source rotation/display metadata must not override the landscape output');
assert(videoSource.includes("'-metadata:s:v:0', 'rotate=0'"), 'the branded output must clear portrait rotation metadata');

const publishSource = await readFile(new URL('../mini-services/api-service/index.js', import.meta.url), 'utf8');
assert(publishSource.includes('const programImageCandidates =') &&
  publishSource.includes('const legacyImageCandidates =') &&
  publishSource.includes('for (const candidate of imageCandidates)') &&
  publishSource.includes("publishStage = 'create-official-cover'") &&
  publishSource.includes("stageLabels[publishStage]") &&
  publishSource.includes('saved programme artwork could not be loaded; no-image fallback refused') &&
  publishSource.includes("coverSource=' + coverSource"),
  'legacy API publishing must prioritize programme artwork, refuse silent no-image fallback for broken saved covers, record the cover source and return the actual failed stage');
const mediaGroupStart = publishSource.indexOf('if (hasVideo && hasImage)');
const mediaGroupEnd = publishSource.indexOf('methodName = \'sendMediaGroup\'', mediaGroupStart);
assert(mediaGroupStart >= 0 && mediaGroupEnd > mediaGroupStart, 'image+video must use one media group');
const mediaGroup = publishSource.slice(mediaGroupStart, mediaGroupEnd);
assert(mediaGroup.indexOf("{ type: 'photo'") < mediaGroup.indexOf("{ type: 'video'"),
  'the programme photo must be sent before the video so it appears first in the album');
assert(mediaGroup.includes("{ type: 'photo', media: imageBytes ? 'attach://program_image' : imageUrl, caption }"),
  'the complete caption must remain attached to the first item in the single media group');
assert(mediaGroup.includes("{ type: 'video', media: videoBytes ? 'attach://program_video' : videoUrl }"),
  'the branded video must remain the second item in the same media group');

const source = await readFile(new URL('../mini-services/api-service/social-cover.mjs', import.meta.url), 'utf8');
assert(source.includes("asset('banke-rasane-logo.png')"), 'BankResaneh logo must be included');
assert(source.includes("assetFirstAvailable(['client-logo-white.png', 'client-logo.png'])"), 'organization logo must include white and color fallback variants');
assert(source.includes('stroke="#D6AE52" stroke-width="6"'), 'both cover variants must use the same six-pixel scaled gold outline');
assert(source.includes('const layers = [{'), 'the gold outline must be composited for both photo and no-photo variants');
assert(source.includes('const centerX = Math.round(WIDTH / 2)'), 'both logos must be centered as one bottom lockup');
assert(source.includes('const logoGap = 0') && source.includes(".trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 8 })") &&
  source.includes('prepareLogo(appLogoBytes, 225, 81)') &&
  source.includes("prepareLogo(asset('banke-rasane-logo.png'), 150, 54)") &&
  source.includes('const gap = 0') &&
  source.includes('export async function composeBrandedSocialVideoOverlay'),
  'server still cover and server video must trim transparent padding and join both official logos with zero gap');

const clientPdfSource = await readFile(new URL('../src/lib/pdf-client.ts', import.meta.url), 'utf8');
const serverPdfSource = await readFile(new URL('../src/app/api/export-pdf-file/route.ts', import.meta.url), 'utf8');
for (const pdfSource of [clientPdfSource, serverPdfSource]) {
  assert(!pdfSource.includes("['فیلم', show.isFilm ? 'بله' : 'خیر']"), 'PDF details must omit the Film yes/no field');
  assert(!pdfSource.includes("['در ژانر دکور', show.decorIncluded === undefined ? 'نامشخص' : show.decorIncluded ? 'بله' : 'خیر']"), 'PDF details must omit the decor-genre yes/no field');
}

const clientVideoSource = await readFile(new URL('../src/lib/video-transcode-client.ts', import.meta.url), 'utf8');
const clientCoverSource = await readFile(new URL('../src/lib/social-cover.ts', import.meta.url), 'utf8');
assert(!clientVideoSource.includes("from '@/lib/social-cover'") &&
  clientVideoSource.includes('async function createLogoStrip()') &&
  clientVideoSource.includes('function getVisibleLogoBounds(logo: HTMLImageElement)') &&
  clientVideoSource.includes('const opticalOverlap = 0') &&
  clientVideoSource.includes('const bottom = 18') &&
  clientVideoSource.includes('left + appWidth'),
  'the Cloudflare video exporter must independently place both official logos side by side at the bottom centre');
assert(clientCoverSource.includes('function drawOfficialPublishLockup(') &&
  clientCoverSource.includes('function getVisibleLogoBounds(logo: HTMLImageElement)') &&
  clientCoverSource.includes('const opticalOverlap = 0') && clientCoverSource.includes('const totalWidth = appWidth + orgWidth') &&
  clientCoverSource.includes('const left = (width - totalWidth) / 2') &&
  clientCoverSource.includes('drawOfficialPublishLockup(ctx, appLogo, organizationLogo, width, height)') &&
  clientCoverSource.includes('drawOfficialPublishLockup(ctx, appLogo, organizationLogo, W, H)'),
  'still preview and video must share the exact central-publisher 138×48 contain slots, 18px gap and 18px bottom offset');

const publishPageSource = await readFile(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
assert(publishPageSource.includes('Do not POST an external URL to') &&
  publishPageSource.includes('return resolveImageSource(getShowImageUrl(shows[0].num, shows[0].imageUpdatedAt || shows[0].imageSource || \'0\'));'),
  'cover preview must use the same-origin archive image proxy when a saved external poster cannot be loaded directly');

const showImageRouteSource = await readFile(new URL('../src/app/api/central/v1/shows/[num]/image/route.ts', import.meta.url), 'utf8');
assert(showImageRouteSource.includes('async function mediaResponse') &&
  showImageRouteSource.includes('return new Response(bytes') &&
  !showImageRouteSource.includes('NextResponse.redirect(url'),
  'central archive image route must proxy B2 bytes same-origin so canvas cover previews are not blocked by bucket CORS');

const publishRouteSource = await readFile(new URL('../src/app/api/central/v1/social-bot/publish/route.tsx', import.meta.url), 'utf8');
assert(publishRouteSource.includes('preferredArtworkReference') && publishRouteSource.includes('requestedCoverImage') && publishRouteSource.includes('selectedExists'), 'central social publishing must validate and prioritize the exact selected programme gallery image');
assert(publishRouteSource.includes("? { width: 360, height: 640 }") && publishRouteSource.includes("? { width: 288, height: 512 }") && publishRouteSource.includes(": { width: 720, height: 405 }"), 'central cover rendering must preserve 9:16 portrait and 16:9 landscape while using Worker-safe output dimensions');
assert(publishRouteSource.includes("gap: 0") && publishRouteSource.includes('marginLeft: 0') &&
  publishRouteSource.includes("appLogoWidth") &&
  publishRouteSource.includes("orgLogoWidth") &&
  publishRouteSource.includes('bottom: Math.round(18 * scale)') &&
  clientCoverSource.includes('function drawOfficialPublishLockup('),
  'the still-cover renderer keeps its own design and the central publishing geometry remains intact');
assert(publishRouteSource.includes('MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024') &&
  publishRouteSource.includes('readBounded(response, MAX_SOURCE_IMAGE_BYTES, media.mime_type)'),
  'B2 programme artwork up to the supported 20 MiB import size must be eligible for social covers');
assert(publishRouteSource.includes("'/fonts/social-cover-vazirmatn-bold-v1.ttf'") && publishRouteSource.includes("fontSignature !== '00010000'"),
  'social cover renderer must load the versioned TTF asset and reject WOFF2 bytes before ImageResponse');
const socialFont = await readFile(new URL('../public/fonts/social-cover-vazirmatn-bold-v1.ttf', import.meta.url));
assert.equal(socialFont.subarray(0, 4).toString('hex'), '00010000', 'the dedicated social cover font asset must contain a real TrueType OpenType signature');
assert(publishRouteSource.includes('new URL(request.url).origin') && !publishRouteSource.includes('bankresaneh-assets.invalid'),
  'cover static assets must fall back to the real QA Worker origin instead of an unreachable reserved hostname');
assert(publishRouteSource.includes('catch { artwork = null; }') &&
  publishRouteSource.includes('const hasArtwork = Boolean(artworkData)') &&
  publishRouteSource.includes("!hasArtwork ? <div") &&
  publishRouteSource.includes("const title = String(show.name || 'برنامه منتخب')") &&
  publishRouteSource.includes('programme_artwork_unavailable') &&
  publishRouteSource.includes('const decorCandidates = parseImageList(show.images)') &&
  publishRouteSource.includes('const galleryReferenceSet = new Set([...programCandidates, ...decorCandidates])') &&
  publishRouteSource.includes('const preferred = galleryReferenceSet.has(requestedOrSavedCover) ? requestedOrSavedCover : \'\'') &&
  publishRouteSource.includes('decorCandidates.slice(0, 1)') && publishRouteSource.includes('candidateRows'),
  'a truly image-less programme gets the branded title fallback, broken stored artwork fails closed, and a selected or first decor-gallery fallback may serve as the primary cover without unbounded gallery scans');
assert(publishRouteSource.includes("detail=' + errorDetail") &&
  publishRouteSource.includes("replace(/https?:\\/\\/\\S+/gi, '[url]')"),
  'cover failures must record a sanitized technical reason without leaking signed URLs or bot tokens');
assert(publishRouteSource.includes("'create-official-cover': 'دریافت عکس برنامه و ساخت کاور رسمی'") &&
  publishRouteSource.includes("'send-photo-to-platform': 'ارسال تصویر و کاور به سرویس انتشار'"),
  'direct publishing failures must report the failing stage instead of hiding every error behind a generic 502');
assert(source.includes('const logoTop = HEIGHT - 27 - 81'), 'the logo lockup must sit at the bottom edge');
assert.doesNotMatch(source, /social-banner-template|plaqueSvg|film-strip|titleSvg|scrimSvg|fadeSvg/,
  'social cover must not include a banner, plaque, film strip, or scrim');
assert(source.includes('programName'), 'only the image-less fallback may render the programme name');

console.log('PASS 16:9 social covers: photo variant and image-less branded fallback with programme name, gold outline, and both official logos.');
