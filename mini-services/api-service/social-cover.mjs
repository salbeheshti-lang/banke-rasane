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

async function prepareLogo(bytes, width, height) {
  if (!bytes?.length) return null;
  try {
    // Remove the source PNG's transparent canvas before sizing. Otherwise two
    // zero-gap image boxes can still show a large optical gap between the marks.
    const trimmed = await sharp(bytes).rotate()
      .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 8 })
      .resize({ width, height, fit: 'inside' }).png().toBuffer();
    const meta = await sharp(trimmed).metadata();
    if (!meta.width || !meta.height) return null;
    return { input: trimmed, width: meta.width, height: meta.height };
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
export async function composeBrandedSocialCover({ artwork, programName }) {
  const hasArtwork = Buffer.isBuffer(artwork) && artwork.length > 0;
  const background = hasArtwork
    ? await (async () => {
        const source = sharp(artwork, { failOn: 'error' }).rotate();
        const metadata = await source.metadata();
        if (!metadata.width || !metadata.height) throw new Error('Programme artwork dimensions are unavailable.');
        const backdrop = await source.clone()
          .resize(WIDTH, HEIGHT, { fit: 'cover', position: 'centre' })
          .blur(26).modulate({ brightness: 0.62 })
          .jpeg({ quality: 88, mozjpeg: true }).toBuffer();
        const completeArtwork = await source.clone()
          .resize(WIDTH, HEIGHT, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
          .png().toBuffer();
        // Keep the entire sharp source visible; only the soft background is cropped.
        return sharp(backdrop).composite([{ input: completeArtwork, left: 0, top: 0 }])
          .jpeg({ quality: 92, mozjpeg: true }).toBuffer();
      })()
    : await sharp(fallbackArtworkSvg(programName)).png().toBuffer();

  const [appLogoBytes, organizationLogoBytes] = [
    asset('banke-rasane-logo.png'),
    assetFirstAvailable(['client-logo-white.png', 'client-logo.png']),
  ];
  const appLogo = await prepareLogo(appLogoBytes, 225, 81);
  const organizationLogo = await prepareLogo(organizationLogoBytes, 225, 81);
  if (!appLogo || !organizationLogo) throw new Error('Both official social-post logos must be available.');

  const logoGap = 0;
  const logoRowWidth = appLogo.width + organizationLogo.width + logoGap;
  const centerX = Math.round(WIDTH / 2);
  let x = Math.round(centerX - logoRowWidth / 2);
  const logoTop = HEIGHT - 27 - 81;
  const layers = [{
    // Apply the same frame as a final compositing layer for both the real-photo
    // and no-photo variants, so neither branch can silently lose the gold edge.
    input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + WIDTH + '" height="' + HEIGHT + '">' +
      '<rect x="' + Math.round(WIDTH * 0.0073) + '" y="' + Math.round(HEIGHT * 0.013) +
      '" width="' + (WIDTH * 0.9854) + '" height="' + (HEIGHT * 0.974) +
      '" fill="none" stroke="#D6AE52" stroke-width="6"/></svg>'),
    left: 0,
    top: 0,
  }];
  for (const logo of [appLogo, organizationLogo]) {
    const y = logoTop + Math.round((81 - logo.height) / 2);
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
export async function composeBrandedSocialVideoOverlay() {
  const appLogo = await prepareLogo(asset('banke-rasane-logo.png'), 150, 54);
  const organizationLogo = await prepareLogo(assetFirstAvailable(['client-logo-white.png', 'client-logo.png']), 150, 54);
  if (!appLogo || !organizationLogo) throw new Error('Both official social-post logos must be available.');
  // Crop transparent source margins and join the visible 150×54 logo marks directly.
  const gap = 0;
  const width = appLogo.width + organizationLogo.width + gap;
  const height = Math.max(appLogo.height, organizationLogo.height);
  return sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  }).composite([
    { input: appLogo.input, left: 0, top: Math.round((height - appLogo.height) / 2) },
    { input: organizationLogo.input, left: appLogo.width + gap, top: Math.round((height - organizationLogo.height) / 2) },
  ]).png().toBuffer();
}
