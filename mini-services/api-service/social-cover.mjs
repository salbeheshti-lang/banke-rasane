import sharp from 'sharp';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

const WIDTH = 1920;
const HEIGHT = 1080;
const TEMPLATE_ASPECT = 2474 / 695;

function asset(name) {
  const bundled = join(MODULE_DIR, 'assets', name);
  const source = existsSync(bundled) ? bundled : join(resolve(MODULE_DIR, '../../public'), name);
  if (!existsSync(source)) throw new Error('Missing official social-cover asset: ' + name);
  return readFileSync(source);
}

function xml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[char]);
}

async function prepareLogo(bytes) {
  if (!bytes?.length) return null;
  try {
    const trimmed = await sharp(bytes).rotate().trim({ background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .resize({ width: 220, height: 112, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    const meta = await sharp(trimmed).metadata();
    if (!meta.width || !meta.height) return null;
    return { input: trimmed, width: meta.width, height: meta.height };
  } catch {
    const fallback = await sharp(bytes).rotate().resize({ width: 220, height: 112, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    const meta = await sharp(fallback).metadata();
    if (!meta.width || !meta.height) return null;
    return { input: fallback, width: meta.width, height: meta.height };
  }
}

/**
 * Compose the same official 16:9 end-board used by the app's share preview.
 * All source media and branding are selected server-side from the archive and
 * the repository's official assets; callers cannot supply arbitrary cover art.
 */
export async function composeBrandedSocialCover({ artwork, title, programLogo = null }) {
  if (!Buffer.isBuffer(artwork) || !artwork.length) throw new Error('Programme artwork is required for a branded social cover.');

  const [template, appLogo, organizationLogo] = [
    asset('social-banner-template.png'),
    asset('banke-rasane-logo.png'),
    asset('client-logo-white.png'),
  ];

  const background = await sharp(artwork, { failOn: 'error' }).rotate()
    .resize(WIDTH, HEIGHT, { fit: 'cover', position: 'centre' })
    .jpeg({ quality: 91, mozjpeg: true }).toBuffer();

  const bannerWidth = Math.round(WIDTH * 0.86);
  const bannerHeight = Math.round(bannerWidth / TEMPLATE_ASPECT);
  const bannerLeft = Math.round((WIDTH - bannerWidth) / 2);
  const bannerTop = Math.round(HEIGHT * 0.92 - bannerHeight);
  const banner = await sharp(template).resize(bannerWidth, bannerHeight, { fit: 'fill' }).png().toBuffer();

  const cleanTitle = xml(String(title || 'برنامه منتخب').replace(/\\s+/g, ' ').trim() || 'برنامه منتخب');
  const fontSize = Math.max(48, Math.min(98, Math.round(98 * Math.min(1, 30 / Math.max(1, String(title || '').length)))));
  const titleSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
    <defs>
      <filter id="shadow" x="-30%" y="-30%" width="160%" height="180%">
        <feGaussianBlur in="SourceAlpha" stdDeviation="7"/>
        <feOffset dy="4" result="offset"/>
        <feComponentTransfer><feFuncA type="linear" slope="0.7"/></feComponentTransfer>
        <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
      <linearGradient id="gold" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#fffdf4"/><stop offset="1" stop-color="#f2dca6"/>
      </linearGradient>
    </defs>
    <text x="${Math.round(bannerLeft + bannerWidth * 0.5555)}" y="${Math.round(bannerTop + bannerHeight * 0.56)}"
      text-anchor="middle" direction="rtl" unicode-bidi="plaintext"
      font-family="Noto Naskh Arabic, DejaVu Sans, sans-serif" font-size="${fontSize}" font-weight="700"
      fill="url(#gold)" stroke="#2b2114" stroke-width="2" paint-order="stroke" filter="url(#shadow)">${cleanTitle}</text>
  </svg>`);

  const fadeSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
    <defs><linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#03140f" stop-opacity="0"/>
      <stop offset="0.45" stop-color="#03140f" stop-opacity="0.28"/>
      <stop offset="1" stop-color="#03140f" stop-opacity="0.58"/>
    </linearGradient></defs>
    <rect x="0" y="${Math.max(0, bannerTop - 170)}" width="${WIDTH}" height="${HEIGHT - Math.max(0, bannerTop - 170)}" fill="url(#fade)"/>
  </svg>`);

  const logoItems = [];
  const preparedApp = await prepareLogo(appLogo);
  const preparedProgram = await prepareLogo(programLogo);
  const preparedOrganization = await prepareLogo(organizationLogo);
  if (preparedApp) logoItems.push(preparedApp);
  if (preparedProgram) logoItems.push(preparedProgram);
  if (preparedOrganization) logoItems.push(preparedOrganization);

  const footerSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
    <defs><radialGradient id="scrim"><stop offset="0" stop-color="#020d09" stop-opacity=".66"/><stop offset="1" stop-color="#020d09" stop-opacity="0"/></radialGradient></defs>
    <ellipse cx="960" cy="1016" rx="360" ry="78" fill="url(#scrim)"/>
  </svg>`);

  const layers = [
    { input: fadeSvg, left: 0, top: 0 },
    { input: banner, left: bannerLeft, top: bannerTop },
    { input: titleSvg, left: 0, top: 0 },
    { input: footerSvg, left: 0, top: 0 },
  ];

  if (logoItems.length) {
    const gap = 48;
    const totalWidth = logoItems.reduce((sum, item) => sum + item.width, 0) + gap * (logoItems.length - 1);
    let x = Math.round((WIDTH - totalWidth) / 2);
    const top = 958;
    for (let index = 0; index < logoItems.length; index++) {
      const item = logoItems[index];
      const y = top + Math.round((112 - item.height) / 2);
      layers.push({ input: item.input, left: x, top: y });
      x += item.width;
      if (index < logoItems.length - 1) {
        const diamond = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22"><path d="M11 0 L22 11 L11 22 L0 11 Z" fill="#e9b843" stroke="#fff1c1" stroke-width="1"/></svg>');
        layers.push({ input: diamond, left: x + 13, top: top + 45 });
        x += gap;
      }
    }
  }

  return sharp(background).composite(layers).jpeg({ quality: 91, mozjpeg: true }).toBuffer();
}
