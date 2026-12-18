'use client';

/**
 * Landscape and portrait social cover composer — بانک رسانه.
 *
 * Approved final treatment: original programme artwork, one thin gold outline,
 * and exactly two official logos centred side-by-side at the bottom. No banner,
 * decorative frame, plaque, or programme-name overlay.
 */

export interface SocialCoverInput {
  /** Program artwork (image element, or a video element for first-frame covers). */
  cover?: CanvasImageSource | null;
  /** Legacy compatibility only; never rendered on the image. */
  programName?: string;
  /** Legacy compatibility only; the post shows the two official brand logos. */
  programLogo?: HTMLImageElement | null;
  organizationLogo?: HTMLImageElement | null;
  width?: number;
  height?: number;
}

const APP_LOGO_URL = '/banke-rasane-logo.png';
let appLogoPromise: Promise<HTMLImageElement | null> | null = null;

/**
 * Draw only the approved thin gold outline around the programme artwork.
 */
function drawFloatingGlassFrame(ctx: CanvasRenderingContext2D, W: number, H: number): boolean {
  // One thin gold outline only; no banner, film strip, glass panel, or extra decoration.
  const left = Math.round(W * 0.0073);
  const top = Math.round(H * 0.013);
  ctx.save();
  ctx.strokeStyle = '#D6AE52';
  ctx.lineWidth = Math.max(2, Math.round(W * 0.003125));
  ctx.strokeRect(left, top, W * 0.9854, H * 0.974);
  ctx.restore();
  return true;
}

function loadAppLogo(): Promise<HTMLImageElement | null> {
  if (!appLogoPromise) {
    appLogoPromise = new Promise((resolve) => {
      if (typeof window === 'undefined') {
        resolve(null);
        return;
      }
      const image = new window.Image();
      image.onload = () => {
        const loaded = image.naturalWidth > 0 ? image : null;
        if (!loaded) appLogoPromise = null;
        resolve(loaded);
      };
      image.onerror = () => {
        appLogoPromise = null;
        resolve(null);
      };
      image.src = APP_LOGO_URL;
    });
  }
  return appLogoPromise;
}

/** Preserve every source pixel: a softened full-bleed backdrop fills the canvas,
 * while the original sharp artwork is scaled proportionally to fit inside it. */
function drawCoverPreserveFullImage(ctx: CanvasRenderingContext2D, media: CanvasImageSource, w: number, h: number): boolean {
  const src = media as HTMLImageElement | HTMLVideoElement | HTMLCanvasElement;
  const sw = 'videoWidth' in src ? src.videoWidth : ('naturalWidth' in src ? src.naturalWidth : src.width);
  const sh = 'videoHeight' in src ? src.videoHeight : ('naturalHeight' in src ? src.naturalHeight : src.height);
  if (!sw || !sh) return false;

  // Crop only a softened backdrop; never crop the sharp programme artwork.
  const backdropScale = Math.max(w / sw, h / sh);
  const backdropW = sw * backdropScale;
  const backdropH = sh * backdropScale;
  ctx.save();
  ctx.filter = 'blur(26px) brightness(0.62)';
  ctx.drawImage(media, (w - backdropW) / 2 - 18, (h - backdropH) / 2 - 18, backdropW + 36, backdropH + 36);
  ctx.restore();

  // Contain keeps all four edges of the original source visible.
  const foregroundScale = Math.min(w / sw, h / sh);
  const foregroundW = sw * foregroundScale;
  const foregroundH = sh * foregroundScale;
  ctx.save();
  ctx.filter = 'none';
  ctx.drawImage(media, (w - foregroundW) / 2, (h - foregroundH) / 2, foregroundW, foregroundH);
  ctx.restore();
  return true;
}

/** Deep brand background used when no program artwork is available. */
function drawBrandBackground(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const background = ctx.createLinearGradient(0, 0, w, h);
  background.addColorStop(0, '#08291e');
  background.addColorStop(0.5, '#0d7c4a');
  background.addColorStop(1, '#061a17');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = 'rgba(72, 220, 166, 0.10)';
  ctx.beginPath();
  ctx.arc(w * 0.86, h * 0.22, h * 0.38, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(15, 90, 105, 0.18)';
  ctx.beginPath();
  ctx.arc(w * 0.08, h * 0.86, h * 0.44, 0, Math.PI * 2);
  ctx.fill();
}

/** Multi-stop metallic gold gradient (near-white gold → amber → deep bronze). */
function drawFallbackProgramName(ctx: CanvasRenderingContext2D, name: string | undefined, w: number, h: number) {
  const label = String(name || 'برنامه منتخب').trim().slice(0, 100);
  if (!label) return;
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = label.length > 32
    ? '700 52px Tahoma, Arial, sans-serif'
    : '700 64px Tahoma, Arial, sans-serif';
  ctx.fillStyle = '#FFF3C4';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.42)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 3;
  ctx.fillText(label, w / 2, h * 0.47, w * 0.78);
  ctx.restore();
}

function goldLinearGradient(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
  const grad = ctx.createLinearGradient(x0, y0, x1, y1);
  grad.addColorStop(0, '#FFF3C4');
  grad.addColorStop(0.16, '#F5C542');
  grad.addColorStop(0.34, '#FFE08A');
  grad.addColorStop(0.52, '#E9B843');
  grad.addColorStop(0.72, '#C88F1D');
  grad.addColorStop(1, '#8A5A0A');
  return grad;
}

/**
 * Both source PNGs are cropped to their non-transparent pixel bounds before
 * scaling. The visible artwork is then centred as one row with zero optical gap.
 */
function getVisibleLogoBounds(logo: HTMLImageElement) {
  const scan = document.createElement('canvas');
  scan.width = logo.naturalWidth;
  scan.height = logo.naturalHeight;
  const scanContext = scan.getContext('2d', { willReadFrequently: true });
  if (!scanContext) throw new Error('خواندن محدودهٔ لوگوی رسمی ممکن نشد');
  scanContext.drawImage(logo, 0, 0);
  const { data, width, height } = scanContext.getImageData(0, 0, scan.width, scan.height);
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[(y * width + x) * 4 + 3] > 8) {
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
  }
  if (maxX < minX || maxY < minY) throw new Error('لوگوی رسمی کاملاً شفاف است');
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

function drawOfficialPublishLockup(
  ctx: CanvasRenderingContext2D,
  appLogo: HTMLImageElement,
  organizationLogo: HTMLImageElement,
  width: number,
  height: number,
) {
  const scaleFactor = width / 1280;
  const maxLogoWidth = 150 * scaleFactor;
  const maxLogoHeight = 54 * scaleFactor;
  const bottom = Math.round(18 * scaleFactor);
  const appBounds = getVisibleLogoBounds(appLogo);
  const orgBounds = getVisibleLogoBounds(organizationLogo);
  const appScale = Math.min(maxLogoWidth / appBounds.width, maxLogoHeight / appBounds.height);
  const orgScale = Math.min(maxLogoWidth / orgBounds.width, maxLogoHeight / orgBounds.height);
  const appWidth = appBounds.width * appScale;
  const orgWidth = orgBounds.width * orgScale;
  const appHeight = appBounds.height * appScale;
  const orgHeight = orgBounds.height * orgScale;
  const opticalOverlap = 0;
  const totalWidth = appWidth + orgWidth - opticalOverlap;
  const left = (width - totalWidth) / 2;
  const top = height - bottom - Math.max(appHeight, orgHeight);
  ctx.drawImage(appLogo, appBounds.x, appBounds.y, appBounds.width, appBounds.height,
    left, top + (Math.max(appHeight, orgHeight) - appHeight) / 2, appWidth, appHeight);
  ctx.drawImage(organizationLogo, orgBounds.x, orgBounds.y, orgBounds.width, orgBounds.height,
    left + appWidth, top + (Math.max(appHeight, orgHeight) - orgHeight) / 2, orgWidth, orgHeight);
}

/** Render the exact fixed-slot logo row used by the central Cloudflare cover. */
export async function composeSocialBrandLockup(
  organizationLogo: HTMLImageElement,
  width = 1280,
  height = 720,
): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('آماده‌سازی لوگوهای رسمی برای ویدئو ممکن نشد');
  const appLogo = await loadAppLogo();
  if (!appLogo || !organizationLogo?.naturalWidth || !organizationLogo.naturalHeight) {
    throw new Error('هر دو لوگوی رسمی برای ویدئو باید بارگذاری شوند.');
  }
  drawOfficialPublishLockup(ctx, appLogo, organizationLogo, width, height);
  return canvas;
}

export async function composeSocialCover16x9(input: SocialCoverInput): Promise<HTMLCanvasElement> {
  const W = input.width ?? 1920;
  const H = input.height ?? 1080;
  try {
    if (typeof document !== 'undefined' && document.fonts?.ready) await document.fonts.ready;
  } catch { /* use the available font */ }

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('امکان آماده‌سازی بوم گرافیکی برای انتشار وجود ندارد');

  let coverDrawn = false;
  if (input.cover) {
    try { coverDrawn = drawCoverPreserveFullImage(ctx, input.cover, W, H); } catch { coverDrawn = false; }
  }
  if (!coverDrawn) {
    drawBrandBackground(ctx, W, H);
    drawFallbackProgramName(ctx, input.programName, W, H);
  }

  // Keep the complete original programme photograph sharp and uncropped over the softened backdrop.

  // Apply only the approved thin gold border.
  const frameDrawn = drawFloatingGlassFrame(ctx, W, H);
  if (!frameDrawn) throw new Error('قاب رسمی انتشار بارگذاری نشد؛ خروجی بدون قاب مجاز نیست.');

  // Match the exact fixed contain slots used by the central publisher.
  const appLogo = await loadAppLogo();
  const organizationLogo = input.organizationLogo;
  if (!appLogo || !organizationLogo?.naturalWidth || !organizationLogo.naturalHeight) {
    throw new Error('هر دو لوگوی رسمی برای انتشار باید بارگذاری شوند.');
  }
  drawOfficialPublishLockup(ctx, appLogo, organizationLogo, W, H);

  return canvas;
}

/** Convenience: compose and return a JPEG data URL (used by the direct-send flow). */
export async function composeSocialCoverDataUrl(input: SocialCoverInput, quality = 0.92): Promise<string> {
  const canvas = await composeSocialCover16x9(input);
  return canvas.toDataURL('image/jpeg', quality);
}
