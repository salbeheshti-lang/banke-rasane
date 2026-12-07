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

async function prepareLogo(bytes) {
  if (!bytes?.length) return null;
  try {
    const trimmed = await sharp(bytes).rotate().trim({ background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .resize({ width: 250, height: 118, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    const meta = await sharp(trimmed).metadata();
    return meta.width && meta.height ? { input: trimmed, width: meta.width, height: meta.height } : null;
  } catch {
    return null;
  }
}

/**
 * Compose the approved 16:9 programme image: original artwork, multilayer
 * metallic-gold glass frame and the two official logos. The old banner and
 * programme-name overlay are intentionally absent.
 */
export async function composeBrandedSocialCover({ artwork }) {
  if (!Buffer.isBuffer(artwork) || !artwork.length) throw new Error('Programme artwork is required for a branded social cover.');

  const [appLogoBytes, organizationLogoBytes] = [
    asset('banke-rasane-logo.png'),
    asset('client-logo-white.png'),
  ];
  const background = await sharp(artwork, { failOn: 'error' })
    .rotate().resize(WIDTH, HEIGHT, { fit: 'cover', position: 'centre' })
    .jpeg({ quality: 92, mozjpeg: true }).toBuffer();

  const fadeSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
    <defs><linearGradient id="footer" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#020e0a" stop-opacity="0"/>
      <stop offset="1" stop-color="#020e0a" stop-opacity=".66"/>
    </linearGradient></defs>
    <rect x="0" y="760" width="${WIDTH}" height="320" fill="url(#footer)"/>
  </svg>`);
  const frameSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
    <defs>
      <linearGradient id="gold" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#fff5ce"/>
        <stop offset=".16" stop-color="#d9a83b"/>
        <stop offset=".34" stop-color="#fff0ad"/>
        <stop offset=".53" stop-color="#c88f1d"/>
        <stop offset=".73" stop-color="#f4d477"/>
        <stop offset="1" stop-color="#80520d"/>
      </linearGradient>
      <linearGradient id="shine" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#fff" stop-opacity=".38"/>
        <stop offset=".45" stop-color="#fff" stop-opacity=".05"/>
        <stop offset="1" stop-color="#fff" stop-opacity="0"/>
      </linearGradient>
      <filter id="shadow" x="-10%" y="-10%" width="120%" height="120%">
        <feGaussianBlur stdDeviation="9"/>
      </filter>
    </defs>
    <rect x="26" y="26" width="1868" height="1028" rx="38" fill="none" stroke="#020b08" stroke-opacity=".85" stroke-width="26" filter="url(#shadow)"/>
    <rect x="28" y="28" width="1864" height="1024" rx="36" fill="none" stroke="url(#gold)" stroke-width="18"/>
    <rect x="43" y="43" width="1834" height="994" rx="27" fill="none" stroke="#fff4c9" stroke-opacity=".92" stroke-width="5"/>
    <rect x="51" y="51" width="1818" height="978" rx="22" fill="none" stroke="#6f4812" stroke-opacity=".92" stroke-width="3"/>
    <rect x="48" y="48" width="1824" height="112" rx="20" fill="url(#shine)"/>
    <path d="M75 170 V82 Q75 65 92 65 H1828" fill="none" stroke="#fff" stroke-opacity=".48" stroke-width="3"/>
  </svg>`);
  const scrimSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
    <defs><radialGradient id="scrim"><stop offset="0" stop-color="#020d09" stop-opacity=".78"/><stop offset="1" stop-color="#020d09" stop-opacity="0"/></radialGradient></defs>
    <ellipse cx="960" cy="1000" rx="390" ry="92" fill="url(#scrim)"/>
  </svg>`);

  const appLogo = await prepareLogo(appLogoBytes);
  const organizationLogo = await prepareLogo(organizationLogoBytes);
  if (!appLogo || !organizationLogo) throw new Error('Both official social-post logos must be available.');

  const gap = 78;
  const diamondSize = 22;
  const totalWidth = appLogo.width + organizationLogo.width + gap + diamondSize;
  let x = Math.round((WIDTH - totalWidth) / 2);
  const logoTop = 934;
  const layers = [
    { input: fadeSvg, left: 0, top: 0 },
    { input: scrimSvg, left: 0, top: 0 },
  ];
  for (const logo of [appLogo, organizationLogo]) {
    const y = logoTop + Math.round((118 - logo.height) / 2);
    layers.push({ input: logo.input, left: x, top: y });
    x += logo.width;
    if (logo === appLogo) {
      const diamond = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${diamondSize}" height="${diamondSize}"><path d="M11 0 L22 11 L11 22 L0 11 Z" fill="#e9b843" stroke="#fff1c1" stroke-width="1.2"/></svg>`);
      layers.push({ input: diamond, left: x + Math.round((gap - diamondSize) / 2), top: logoTop + 48 });
      x += gap;
    }
  }
  layers.push({ input: frameSvg, left: 0, top: 0 });
  return sharp(background).composite(layers).jpeg({ quality: 92, mozjpeg: true }).toBuffer();
}
