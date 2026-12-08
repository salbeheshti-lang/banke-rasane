import sharp from 'sharp';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const WIDTH = 1920;
const HEIGHT = 1080;
const TEMPLATE_WIDTH = 2474;
const TEMPLATE_HEIGHT = 695;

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

async function prepareLogo(bytes) {
  if (!bytes?.length) return null;
  try {
    const trimmed = await sharp(bytes).rotate().trim({ background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .resize({ width: 190, height: 84, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    const meta = await sharp(trimmed).metadata();
    return meta.width && meta.height ? { input: trimmed, width: meta.width, height: meta.height } : null;
  } catch {
    return null;
  }
}

/**
 * Reuse the approved emerald/gold floating frame and film-strip architecture.
 * The central glass banner is punched out so the programme photograph remains
 * unobstructed; only its sculptural frame, diagonal layers and film strip stay.
 * Exactly two official logos are placed beneath it. No title is rendered.
 */
export async function composeBrandedSocialCover({ artwork }) {
  if (!Buffer.isBuffer(artwork) || !artwork.length) throw new Error('Programme artwork is required for a branded social cover.');

  const [template, appLogoBytes, organizationLogoBytes] = [
    asset('social-banner-template.png'),
    asset('banke-rasane-logo.png'),
    assetFirstAvailable(['client-logo-white.png', 'client-logo.png']),
  ];
  const background = await sharp(artwork, { failOn: 'error' })
    .rotate().resize(WIDTH, HEIGHT, { fit: 'cover', position: 'centre' })
    .jpeg({ quality: 92, mozjpeg: true }).toBuffer();

  const fadeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + WIDTH + '" height="' + HEIGHT + '">' +
    '<defs><linearGradient id="footer" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0" stop-color="#020e0a" stop-opacity="0"/>' +
    '<stop offset="1" stop-color="#020e0a" stop-opacity=".58"/>' +
    '</linearGradient></defs><rect x="0" y="760" width="' + WIDTH + '" height="320" fill="url(#footer)"/></svg>');

  // Punch out only the broad central banner surface. The gold bevel, emerald
  // diagonal layers and curved film strip from the approved asset are retained.
  const cutoutSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + TEMPLATE_WIDTH + '" height="' + TEMPLATE_HEIGHT + '">' +
    '<polygon points="430,184 2135,194 1888,452 286,444" fill="#fff"/></svg>');
  const floatingFrame = await sharp(template, { failOn: 'error' })
    .composite([{ input: cutoutSvg, blend: 'dest-out' }])
    .png().toBuffer();
  const frameWidth = Math.round(WIDTH * 0.72);
  const frameHeight = Math.round(frameWidth * TEMPLATE_HEIGHT / TEMPLATE_WIDTH);
  const frameLayer = await sharp(floatingFrame)
    .resize(frameWidth, frameHeight, { fit: 'fill' }).png().toBuffer();
  const frameLeft = WIDTH - frameWidth;
  const frameTop = Math.round(HEIGHT * 0.54);

  const appLogo = await prepareLogo(appLogoBytes);
  const organizationLogo = await prepareLogo(organizationLogoBytes);
  if (!appLogo || !organizationLogo) throw new Error('Both official social-post logos must be available.');

  const gap = 48;
  const diamondSize = 18;
  const totalWidth = appLogo.width + organizationLogo.width + gap + diamondSize;
  const centerX = Math.round(WIDTH * 0.78);
  let x = Math.round(centerX - totalWidth / 2);
  const logoTop = 986;
  const scrimSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + WIDTH + '" height="' + HEIGHT + '">' +
    '<defs><radialGradient id="scrim"><stop offset="0" stop-color="#020d09" stop-opacity=".78"/><stop offset="1" stop-color="#020d09" stop-opacity="0"/></radialGradient></defs>' +
    '<ellipse cx="' + centerX + '" cy="1028" rx="300" ry="76" fill="url(#scrim)"/></svg>');
  const layers = [
    { input: fadeSvg, left: 0, top: 0 },
    { input: frameLayer, left: frameLeft, top: frameTop },
    { input: scrimSvg, left: 0, top: 0 },
  ];
  for (const logo of [appLogo, organizationLogo]) {
    const y = logoTop + Math.round((84 - logo.height) / 2);
    layers.push({ input: logo.input, left: x, top: y });
    x += logo.width;
    if (logo === appLogo) {
      const diamond = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + diamondSize + '" height="' + diamondSize + '">' +
        '<path d="M9 0 L18 9 L9 18 L0 9 Z" fill="#e9b843" stroke="#fff1c1" stroke-width="1"/></svg>');
      layers.push({ input: diamond, left: x + Math.round((gap - diamondSize) / 2), top: logoTop + 33 });
      x += gap;
    }
  }

  return sharp(background).composite(layers).jpeg({ quality: 92, mozjpeg: true }).toBuffer();
}
