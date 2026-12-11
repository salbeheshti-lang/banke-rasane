import sharp from 'sharp';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const WIDTH = 1920;
const HEIGHT = 1080;

function asset(name) {
  const candidates = [
    join(MODULE_DIR, 'assets', name),
    resolve(MODULE_DIR, '../next-service-dist/public', name),
    resolve(MODULE_DIR, '../../public', name),
  ];
  const source = candidates.find(candidate => existsSync(candidate));
  if (!source) throw new Error('Missing official social-cover asset: ' + name);
  return readFileSync(source);
}

function assetFirstAvailable(names) {
  for (const name of names) {
    try {
      const bytes = asset(name);
      if (bytes?.length > 100) return bytes;
    } catch { /* try the next bundled official variant */ }
  }
  throw new Error('Both official organization-logo variants are unavailable.');
}

function escapeXml(value) {
  return String(value || '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[char]);
}

async function prepareLogo(bytes) {
  if (!bytes?.length) return null;
  try {
    const fitted = await sharp(bytes).rotate().trim({ background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .resize({ width: 190, height: 84, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    const meta = await sharp(fitted).metadata();
    if (!meta.width || !meta.height) return null;
    // Both official marks occupy the same transparent 190×84 slot. This keeps
    // their alignment and visual footprint consistent on still covers and video.
    const normalized = await sharp({
      create: { width: 190, height: 84, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).composite([{
      input: fitted,
      left: Math.floor((190 - meta.width) / 2),
      top: Math.floor((84 - meta.height) / 2),
    }]).png().toBuffer();
    return { input: normalized, width: 190, height: 84 };
  } catch {
    return null;
  }
}

function fallbackArtworkSvg(programName) {
  const safeName = escapeXml(String(programName || 'برنامه منتخب').trim().slice(0, 100));
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + WIDTH + '" height="' + HEIGHT + '">' +
      '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">' +
        '<stop offset="0" stop-color="#08291e"/><stop offset=".52" stop-color="#0d7c4a"/><stop offset="1" stop-color="#061a17"/>' +
      '</linearGradient><radialGradient id="glow"><stop offset="0" stop-color="#48dca6" stop-opacity=".2"/><stop offset="1" stop-color="#48dca6" stop-opacity="0"/></radialGradient></defs>' +
      '<rect width="100%" height="100%" fill="url(#bg)"/>' +
      '<circle cx="1640" cy="230" r="430" fill="url(#glow)"/>' +
      '<circle cx="150" cy="930" r="480" fill="#0f5a69" opacity=".16"/>' +
      '<text x="960" y="505" text-anchor="middle" direction="rtl" unicode-bidi="plaintext" ' +
        'font-family="Noto Naskh Arabic, Noto Sans Arabic, sans-serif" font-size="76" font-weight="700" fill="#fff3c4">' +
        safeName + '</text>' +
    '</svg>',
    'utf8'
  );
}

/**
 * Official minimal social cover: original artwork when available; otherwise
 * a branded emerald fallback with the programme name. Both variants retain
 * the thin gold outline and exactly two official logos.
 */
export async function composeBrandedSocialCover({ artwork, programName, organizationLogo: configuredOrganizationLogoBytes }) {
  const hasArtwork = Buffer.isBuffer(artwork) && artwork.length > 0;
  const background = hasArtwork
    ? await sharp(artwork, { failOn: 'error' })
        .rotate().resize(WIDTH, HEIGHT, { fit: 'cover', position: 'centre' })
        .jpeg({ quality: 92, mozjpeg: true }).toBuffer()
    : await sharp(fallbackArtworkSvg(programName)).png().toBuffer();

  const [appLogoBytes, organizationLogoBytes] = [
    asset('banke-rasane-logo.png'),
    Buffer.isBuffer(configuredOrganizationLogoBytes) && configuredOrganizationLogoBytes.length
      ? configuredOrganizationLogoBytes
      : assetFirstAvailable(['client-logo-white.png', 'client-logo.png']),
  ];
  const appLogo = await prepareLogo(appLogoBytes);
  const organizationLogo = await prepareLogo(organizationLogoBytes);
  if (!appLogo || !organizationLogo) throw new Error('Both official social-post logos must be available.');

  const logoGap = 18;
  const logoRowWidth = appLogo.width + organizationLogo.width + logoGap;
  const centerX = Math.round(WIDTH / 2);
  let x = Math.round(centerX - logoRowWidth / 2);
  const logoTop = HEIGHT - 100;
  const layers = [{
    // Apply the same frame as a final compositing layer for both the real-photo
    // and no-photo variants, so neither branch can silently lose the gold edge.
    input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + WIDTH + '" height="' + HEIGHT + '">' +
      '<rect x="14" y="14" width="' + (WIDTH - 28) + '" height="' + (HEIGHT - 28) +
      '" fill="none" stroke="#D6AE52" stroke-width="5"/></svg>'),
    left: 0,
    top: 0,
  }];
  for (const logo of [appLogo, organizationLogo]) {
    const y = logoTop + Math.round((84 - logo.height) / 2);
    layers.push({ input: logo.input, left: x, top: y });
    x += logo.width + logoGap;
  }

  return sharp(background).composite(layers).jpeg({ quality: 92, mozjpeg: true }).toBuffer();
}

/**
 * Transparent horizontal strip containing the same two official logos used
 * on the static social cover. The strip is scaled proportionally to each
 * video's width by FFmpeg, so portrait and landscape videos keep logo shape.
 */
export async function composeBrandedSocialVideoOverlay(organizationLogoBytes) {
  const appLogo = await prepareLogo(asset('banke-rasane-logo.png'));
  const organizationLogo = await prepareLogo(
    Buffer.isBuffer(organizationLogoBytes) && organizationLogoBytes.length
      ? organizationLogoBytes
      : assetFirstAvailable(['client-logo-white.png', 'client-logo.png'])
  );
  if (!appLogo || !organizationLogo) throw new Error('Both official social-post logos must be available.');
  const gap = 18;
  const width = appLogo.width + organizationLogo.width + gap;
  const height = 84;
  return sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  }).composite([
    { input: appLogo.input, left: 0, top: Math.round((height - appLogo.height) / 2) },
    { input: organizationLogo.input, left: appLogo.width + gap, top: Math.round((height - organizationLogo.height) / 2) },
  ]).png().toBuffer();
}
