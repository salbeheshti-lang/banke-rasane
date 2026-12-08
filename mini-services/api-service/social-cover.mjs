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
 * Official minimal social cover: full-bleed programme artwork, one thin gold
 * outline, and exactly two official logos centred side-by-side at the bottom.
 * No banner, floating frame, plaque, separator, or programme logo.
 */
export async function composeBrandedSocialCover({ artwork }) {
  if (!Buffer.isBuffer(artwork) || !artwork.length) throw new Error('Programme artwork is required for a branded social cover.');

  const [appLogoBytes, organizationLogoBytes] = [
    asset('banke-rasane-logo.png'),
    assetFirstAvailable(['client-logo-white.png', 'client-logo.png']),
  ];
  const background = await sharp(artwork, { failOn: 'error' })
    .rotate().resize(WIDTH, HEIGHT, { fit: 'cover', position: 'centre' })
    .jpeg({ quality: 92, mozjpeg: true }).toBuffer();

  const appLogo = await prepareLogo(appLogoBytes);
  const organizationLogo = await prepareLogo(organizationLogoBytes);
  if (!appLogo || !organizationLogo) throw new Error('Both official social-post logos must be available.');

  const logoGap = 54;
  const logoRowWidth = appLogo.width + organizationLogo.width + logoGap;
  const centerX = Math.round(WIDTH / 2);
  let x = Math.round(centerX - logoRowWidth / 2);
  const logoTop = HEIGHT - 100;
  const layers = [
    {
      input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + WIDTH + '" height="' + HEIGHT + '">' +
        '<rect x="14" y="14" width="' + (WIDTH - 28) + '" height="' + (HEIGHT - 28) +
        '" fill="none" stroke="#D6AE52" stroke-width="5"/></svg>'),
      left: 0,
      top: 0,
    },
  ];
  for (const logo of [appLogo, organizationLogo]) {
    const y = logoTop + Math.round((84 - logo.height) / 2);
    layers.push({ input: logo.input, left: x, top: y });
    x += logo.width + logoGap;
  }

  return sharp(background).composite(layers).jpeg({ quality: 92, mozjpeg: true }).toBuffer();
}
