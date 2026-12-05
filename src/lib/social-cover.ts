'use client';

/**
 * 16:9 social cover composer — بانک رسانه.
 *
 * The client's own broadcast banner template (emerald glass panel, gold
 * bevelled frame, looping film strip) is overlaid on the program artwork:
 *   • the artwork fills the whole 16:9 canvas edge-to-edge,
 *   • the client's banner template PNG is drawn over the lower part of the
 *     frame (transparent asset, ~86% of the width, anchored near the bottom),
 *   • the program name is typeset on the main glass panel,
 *   • both logos (program + organization) are drawn TRANSPARENT — no glass
 *     plates behind them — tightly trimmed and optimised (soft drop shadow,
 *     light bloom for dark marks) directly on the panel's left glass zone,
 *   • the بانک رسانه app's own main logo is drawn top-right on the cover,
 *     broadcast-watermark style (gentle corner scrim + soft shadow), so every
 *     published post carries the app's primary brand mark.
 *
 * A hand-drawn fallback banner is used only if the template asset cannot be
 * loaded (offline/PWA edge cases), so publishing never breaks.
 */

export interface SocialCoverInput {
  /** Program artwork (image element, or a video element for first-frame covers). */
  cover?: CanvasImageSource | null;
  programName: string;
  programLogo?: HTMLImageElement | null;
  organizationLogo?: HTMLImageElement | null;
  width?: number;
  height?: number;
}

/** The client's banner template asset (transparent PNG, 2474×695 = 3× native). */
const TEMPLATE_URL = '/social-banner-template.png';
/** Native aspect ratio of the template (width / height). */
const TEMPLATE_ASPECT = 2474 / 695;

// Geometry measured on the template (fractions of its bounding box):
const TEMPLATE = {
  /** Clean dark-glass zone of the main hero panel — the title area. */
  title: { x0: 0.300, y0: 0.250, x1: 0.811, y1: 0.700 },
  /** Left glass area of the hero panel (between its gold left edge and the
   *  title zone) — where both transparent logos are stacked. */
  logoZone: { x0: 0.196, y0: 0.243, x1: 0.285, y1: 0.756 },
} as const;

let templatePromise: Promise<HTMLImageElement | null> | null = null;

/** Load (and cache) the client's banner template; resolves null on failure. */
function loadBannerTemplate(): Promise<HTMLImageElement | null> {
  if (!templatePromise) {
    templatePromise = new Promise((resolve) => {
      if (typeof window === 'undefined') {
        resolve(null);
        return;
      }
      const image = new window.Image();
      image.onload = () => resolve(image.naturalWidth > 0 ? image : null);
      image.onerror = () => resolve(null);
      image.src = TEMPLATE_URL;
    });
  }
  return templatePromise;
}

/** The app's own main logo (بانک رسانه) stamped on every published cover. */
const APP_LOGO_URL = '/banke-rasane-logo.png';

let appLogoPromise: Promise<HTMLImageElement | null> | null = null;

/** Load (and cache) the بانک رسانه logo; resolves null on failure. */
function loadAppLogo(): Promise<HTMLImageElement | null> {
  if (!appLogoPromise) {
    appLogoPromise = new Promise((resolve) => {
      if (typeof window === 'undefined') {
        resolve(null);
        return;
      }
      const image = new window.Image();
      image.onload = () => resolve(image.naturalWidth > 0 ? image : null);
      image.onerror = () => resolve(null);
      image.src = APP_LOGO_URL;
    });
  }
  return appLogoPromise;
}

/** Draw `media` cover-filling the whole w×h box (center-crop). */
function drawCoverFill(ctx: CanvasRenderingContext2D, media: CanvasImageSource, w: number, h: number): boolean {
  const src = media as HTMLImageElement | HTMLVideoElement;
  const sw = 'videoWidth' in src ? src.videoWidth : src.naturalWidth;
  const sh = 'videoHeight' in src ? src.videoHeight : src.naturalHeight;
  if (!sw || !sh) return false;
  const scale = Math.max(w / sw, h / sh);
  const cropW = w / scale;
  const cropH = h / scale;
  ctx.drawImage(media, (sw - cropW) / 2, (sh - cropH) / 2, cropW, cropH, 0, 0, w, h);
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

/** Soft dark silhouette of the template, blurred and offset — seats the
 * banner on the artwork with cinematic depth. */
function drawTemplateShadow(ctx: CanvasRenderingContext2D, tpl: HTMLImageElement, x: number, y: number, w: number, h: number) {
  const off = document.createElement('canvas');
  off.width = Math.max(2, Math.round(tpl.naturalWidth / 3));
  off.height = Math.max(2, Math.round(tpl.naturalHeight / 3));
  const octx = off.getContext('2d');
  if (!octx) return;
  octx.drawImage(tpl, 0, 0, off.width, off.height);
  octx.globalCompositeOperation = 'source-in';
  octx.fillStyle = 'rgba(2, 12, 8, 0.58)';
  octx.fillRect(0, 0, off.width, off.height);
  ctx.save();
  try {
    ctx.filter = `blur(${Math.max(6, h * 0.045)}px)`;
  } catch {
    /* crisp shadow fallback */
  }
  ctx.drawImage(off, x + w * 0.006, y + h * 0.055, w, h);
  ctx.restore();
}

/** Typeset the program name (RTL, auto-fit) in warm white with a soft gold
 * ambience — matching the template's cream/gold highlight palette. */
function drawProgramName(
  ctx: CanvasRenderingContext2D,
  rawName: string,
  cx: number,
  cy: number,
  maxW: number,
  maxFontSize: number,
  minFontSize: number
) {
  const family = 'Vazirmatn, Tahoma, sans-serif';
  const name = String(rawName || 'برنامه منتخب')
    .replace(/\s+/g, ' ')
    .replace(/\s+-\s+/g, ' – ')
    .trim() || 'برنامه منتخب';
  // Persian/Arabic names need an RTL paragraph direction; Latin names must
  // stay LTR or bidi reordering detaches dashes and punctuation.
  const isRtl = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(name);
  const measure = (text: string, size: number) => {
    ctx.font = `900 ${size}px ${family}`;
    return ctx.measureText(text).width;
  };
  const fitSize = (text: string, start: number, min: number) => {
    let size = start;
    while (size > min && measure(text, size) > maxW) size -= 2;
    return size;
  };

  let lines: string[] = [name];
  let size = fitSize(name, maxFontSize, minFontSize);
  // Long names read better as two balanced lines at a larger size than one
  // cramped line — switch when the split gains meaningful size.
  if (name.includes(' ')) {
    // Glue dashes to the preceding word so a line never starts or ends with
    // a dangling "–" token.
    const words = name
      .split(' ')
      .reduce<string[]>((acc, word) => {
        if (word === '–' && acc.length) acc[acc.length - 1] += ' –';
        else acc.push(word);
        return acc;
      }, []);
    let bestSplit: [string, string] | null = null;
    let bestDiff = Infinity;
    for (let i = 1; i < words.length; i++) {
      const a = words.slice(0, i).join(' ');
      const b = words.slice(i).join(' ');
      const diff = Math.abs(measure(a, 60) - measure(b, 60));
      if (diff < bestDiff) {
        bestDiff = diff;
        bestSplit = [a, b];
      }
    }
    if (bestSplit) {
      const twoLineMax = Math.round(maxFontSize * 0.78);
      const twoSize = Math.min(
        fitSize(bestSplit[0], twoLineMax, minFontSize),
        fitSize(bestSplit[1], twoLineMax, minFontSize)
      );
      if (twoSize > size * 1.16 && twoSize >= minFontSize) {
        lines = [bestSplit[0], bestSplit[1]];
        size = twoSize;
      }
    }
  }

  ctx.save();
  ctx.direction = isRtl ? 'rtl' : 'ltr';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const lineH = size * 1.14;
  const startY = cy - (lines.length - 1) * (lineH / 2);
  ctx.font = `900 ${size}px ${family}`;
  lines.forEach((line, index) => {
    // Warm gold ambient halo behind the lettering.
    ctx.shadowColor = 'rgba(245, 197, 66, 0.30)';
    ctx.shadowBlur = size * 0.34;
    ctx.shadowOffsetY = 0;
    ctx.fillStyle = '#F5C542';
    ctx.fillText(line, cx, startY + index * lineH);
    // Main pass: warm-white letters with a dark drop shadow for contrast.
    ctx.shadowColor = 'rgba(1, 10, 7, 0.66)';
    ctx.shadowBlur = size * 0.16;
    ctx.shadowOffsetY = size * 0.045;
    const fill = ctx.createLinearGradient(0, startY + index * lineH - size * 0.6, 0, startY + index * lineH + size * 0.6);
    fill.addColorStop(0, '#FFFFFF');
    fill.addColorStop(0.62, '#FFFEF6');
    fill.addColorStop(1, '#F4E3AC');
    ctx.fillStyle = fill;
    ctx.fillText(line, cx, startY + index * lineH);
  });
  ctx.restore();
}

/** A drawable logo source (an image, or a processed canvas). */
type LogoSource = HTMLImageElement | HTMLCanvasElement;

/** A logo prepared for optimal display: background keyed out when the file
 * had a solid one, transparent margins trimmed so the mark sits as large and
 * centred as possible, plus a luminance probe used to decide whether it needs
 * the light-lift treatment to stay readable on the dark glass panel. */
interface PreparedLogo {
  source: LogoSource;
  /** Source crop (tight bounding box of the visible mark). */
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** Average luminance of the visible mark (0–255). */
  luminance: number;
}

/** When a logo file carries its own solid background (a JPEG export, a PNG
 * flattened onto white…), key that background out: the border colour is
 * sampled, and if the frame is uniform a flood fill from the edges removes
 * only the reachable background — interior shapes of the same colour stay.
 * Returns the original image untouched when no solid background is found. */
function keyOutSolidBackground(logo: HTMLImageElement): LogoSource {
  const w = logo.naturalWidth;
  const h = logo.naturalHeight;
  if (!w || !h) return logo;
  try {
    // Process at a capped size — enough resolution for the final render.
    const maxSide = 640;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const cw = Math.max(2, Math.round(w * scale));
    const ch = Math.max(2, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const cctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!cctx) return logo;
    cctx.drawImage(logo, 0, 0, cw, ch);
    const imageData = cctx.getImageData(0, 0, cw, ch);
    const data = imageData.data;
    // Already carries transparency? Then it is background-less already.
    let opaque = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 16) opaque++;
    if (opaque < cw * ch * 0.97) return logo;
    // Average border colour.
    let br = 0;
    let bg = 0;
    let bb = 0;
    let n = 0;
    const sampleBorder = (x: number, y: number) => {
      const i = (y * cw + x) * 4;
      br += data[i];
      bg += data[i + 1];
      bb += data[i + 2];
      n++;
    };
    for (let x = 0; x < cw; x++) {
      sampleBorder(x, 0);
      sampleBorder(x, ch - 1);
    }
    for (let y = 1; y < ch - 1; y++) {
      sampleBorder(0, y);
      sampleBorder(cw - 1, y);
    }
    br /= n;
    bg /= n;
    bb /= n;
    // The border must be a fairly uniform colour, else there is no key.
    let dev = 0;
    n = 0;
    const measureDev = (x: number, y: number) => {
      const i = (y * cw + x) * 4;
      dev += (Math.abs(data[i] - br) + Math.abs(data[i + 1] - bg) + Math.abs(data[i + 2] - bb)) / 3;
      n++;
    };
    for (let x = 0; x < cw; x++) {
      measureDev(x, 0);
      measureDev(x, ch - 1);
    }
    for (let y = 1; y < ch - 1; y++) {
      measureDev(0, y);
      measureDev(cw - 1, y);
    }
    if (dev / n > 14) return logo;
    // Flood fill from the border through similar colours only.
    const tolerance = 36;
    const similar = (p: number) => {
      const i = p * 4;
      return Math.max(Math.abs(data[i] - br), Math.abs(data[i + 1] - bg), Math.abs(data[i + 2] - bb)) <= tolerance;
    };
    const visited = new Uint8Array(cw * ch);
    const stack: number[] = [];
    const push = (x: number, y: number) => {
      if (x < 0 || x >= cw || y < 0 || y >= ch) return;
      const p = y * cw + x;
      if (visited[p]) return;
      visited[p] = 1;
      if (similar(p)) stack.push(p);
    };
    for (let x = 0; x < cw; x++) {
      push(x, 0);
      push(x, ch - 1);
    }
    for (let y = 1; y < ch - 1; y++) {
      push(0, y);
      push(cw - 1, y);
    }
    const toClear: number[] = [];
    while (stack.length) {
      const p = stack.pop() as number;
      toClear.push(p);
      const x = p % cw;
      const y = (p - x) / cw;
      push(x - 1, y);
      push(x + 1, y);
      push(x, y - 1);
      push(x, y + 1);
    }
    if (toClear.length < cw * ch * 0.04) return logo; // barely any background
    const cleared = new Uint8Array(cw * ch);
    for (const p of toClear) {
      cleared[p] = 1;
      data[p * 4 + 3] = 0;
    }
    // Soften the cut: opaque neighbours of cleared pixels that are still
    // close to the background colour get partial alpha (anti-aliased edge).
    for (const p of toClear) {
      const x = p % cw;
      const y = (p - x) / cw;
      const neighbours = [
        y > 0 ? p - cw : -1,
        y < ch - 1 ? p + cw : -1,
        x > 0 ? p - 1 : -1,
        x < cw - 1 ? p + 1 : -1,
      ];
      for (const q of neighbours) {
        if (q < 0 || cleared[q]) continue;
        const i = q * 4;
        if (data[i + 3] === 0) continue;
        const d = Math.max(Math.abs(data[i] - br), Math.abs(data[i + 1] - bg), Math.abs(data[i + 2] - bb));
        if (d <= 72) data[i + 3] = Math.min(data[i + 3], Math.round((255 * (d - tolerance)) / (72 - tolerance)));
      }
    }
    cctx.putImageData(imageData, 0, 0);
    return canvas;
  } catch {
    return logo;
  }
}

/** Optimise a logo for display on the banner: key out any solid background,
 * then measure the tight crop box and the average luminance of the visible
 * mark. Falls back to the full image (uncropped, treated as light) if the
 * pixels cannot be read. */
function prepareLogo(logo: HTMLImageElement): PreparedLogo | null {
  if (!logo.naturalWidth || !logo.naturalHeight) return null;
  const source = keyOutSolidBackground(logo);
  const w = 'naturalWidth' in source ? source.naturalWidth : source.width;
  const h = 'naturalHeight' in source ? source.naturalHeight : source.height;
  if (!w || !h) return null;
  const fallback: PreparedLogo = { source, sx: 0, sy: 0, sw: w, sh: h, luminance: 255 };
  try {
    // Analyse a downscaled copy — fast even for huge uploads.
    const maxSide = 180;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const aw = Math.max(1, Math.round(w * scale));
    const ah = Math.max(1, Math.round(h * scale));
    const off = document.createElement('canvas');
    off.width = aw;
    off.height = ah;
    const octx = off.getContext('2d', { willReadFrequently: true });
    if (!octx) return fallback;
    octx.drawImage(source, 0, 0, aw, ah);
    const data = octx.getImageData(0, 0, aw, ah).data;
    let minX = aw;
    let minY = ah;
    let maxX = -1;
    let maxY = -1;
    let lumSum = 0;
    let lumWeight = 0;
    for (let y = 0; y < ah; y++) {
      for (let x = 0; x < aw; x++) {
        const i = (y * aw + x) * 4;
        const alpha = data[i + 3];
        if (alpha <= 12) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        const weight = alpha / 255;
        lumSum += (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) * weight;
        lumWeight += weight;
      }
    }
    if (maxX < 0 || !lumWeight) return null; // fully transparent image
    return {
      source,
      sx: minX / scale,
      sy: minY / scale,
      sw: (maxX - minX + 1) / scale,
      sh: (maxY - minY + 1) / scale,
      luminance: lumSum / lumWeight,
    };
  } catch {
    // Cross-origin pixel protection: keep the logo as-is, assume light.
    return fallback;
  }
}

/** Draw the logos TRANSPARENT — no plates, no boxes — stacked inside the
 * given zone of the dark glass panel. Each mark is tight-trimmed, contained
 * with its aspect preserved, seated with a soft dark drop shadow and, when
 * the mark itself is dark, a faint light bloom so every logo colour reads. */
function drawTransparentLogos(
  ctx: CanvasRenderingContext2D,
  logos: HTMLImageElement[],
  zx: number,
  zy: number,
  zw: number,
  zh: number
) {
  const prepared = logos
    .map((logo) => prepareLogo(logo))
    .filter((item): item is PreparedLogo => item !== null && item.sw > 1 && item.sh > 1);
  if (!prepared.length || zw <= 8 || zh <= 8) return;
  const gap = zh * 0.075;
  const count = prepared.length;
  let slotH = (zh - gap * (count - 1)) / count;
  if (count === 1) slotH = Math.min(slotH, zh * 0.6);
  const totalH = slotH * count + gap * (count - 1);
  let top = zy + (zh - totalH) / 2;
  for (const item of prepared) {
    const pad = Math.min(zw, slotH) * 0.04;
    const boxW = zw - pad * 2;
    const boxH = slotH - pad * 2;
    if (boxW > 4 && boxH > 4) {
      const ratio = Math.min(boxW / item.sw, boxH / item.sh);
      const drawW = item.sw * ratio;
      const drawH = item.sh * ratio;
      const dx = zx + (zw - drawW) / 2;
      const dy = top + (slotH - drawH) / 2;
      ctx.save();
      // Dark marks get a broadcast-style light lift so they stay readable on
      // the dark emerald glass: a wide faint radial wash plus a soft white
      // silhouette glow hugging the mark — calibrated (wash ≈0.3, glow ≈0.75,
      // blur 7% of the mark height, three passes) so it reads as light
      // separation, never a cheap halo ring.
      if (item.luminance < 118) {
        const veryDark = item.luminance < 70;
        const cxL = dx + drawW / 2;
        const cyL = dy + drawH / 2;
        const radius = Math.max(drawW, drawH) * 0.82;
        const wide = Math.max(1, Math.min(1.9, drawW / Math.max(1, drawH)));
        ctx.save();
        ctx.translate(cxL, cyL);
        ctx.scale(wide, 1);
        const wash = ctx.createRadialGradient(0, 0, 0, 0, 0, radius);
        const strength = veryDark ? 0.3 : 0.2;
        wash.addColorStop(0, `rgba(241, 252, 246, ${strength})`);
        wash.addColorStop(0.55, `rgba(241, 252, 246, ${strength * 0.45})`);
        wash.addColorStop(1, 'rgba(241, 252, 246, 0)');
        ctx.fillStyle = wash;
        ctx.beginPath();
        ctx.arc(0, 0, radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        // Soft white silhouette glow behind the mark (drawn offscreen via a
        // far-offset shadow; only the glow lands on the banner).
        const glowAlpha = veryDark ? 0.75 : 0.55;
        const glowBlur = Math.max(6, drawH * (veryDark ? 0.07 : 0.1));
        const passes = veryDark ? 3 : 2;
        for (let pass = 0; pass < passes; pass++) {
          ctx.shadowColor = `rgba(244, 252, 247, ${glowAlpha})`;
          ctx.shadowBlur = glowBlur;
          ctx.shadowOffsetX = 8000;
          ctx.shadowOffsetY = 0;
          ctx.drawImage(item.source, item.sx, item.sy, item.sw, item.sh, dx - 8000, dy, drawW, drawH);
        }
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 0;
      }
      // Soft dark drop shadow — separation from the glass streaks.
      ctx.shadowColor = 'rgba(2, 12, 8, 0.5)';
      ctx.shadowBlur = Math.max(5, drawH * 0.09);
      ctx.shadowOffsetY = Math.max(2, drawH * 0.03);
      ctx.drawImage(item.source, item.sx, item.sy, item.sw, item.sh, dx, dy, drawW, drawH);
      ctx.restore();
    }
    top += slotH + gap;
  }
}

/** Draw the بانک رسانه app's own main logo — the primary brand mark — at the
 * top-right of the cover, broadcast-watermark style. The mark is tightly
 * trimmed and optimised like the banner logos, seated on a gentle corner
 * scrim and a soft drop shadow so it stays readable over any artwork (bright
 * skies, dark scenes, busy photos) without ever covering the banner. */
function drawAppBrandMark(ctx: CanvasRenderingContext2D, logo: HTMLImageElement, W: number, H: number) {
  const prepared = prepareLogo(logo);
  if (!prepared || prepared.sw <= 1 || prepared.sh <= 1) return;
  // The mark is near-square (aspect ≈ 1.2): bound it by both width and height
  // so the wordmark stays fully legible without dominating the artwork.
  const maxW = W * 0.145;
  const maxH = H * 0.215;
  const ratio = Math.min(maxW / prepared.sw, maxH / prepared.sh);
  const drawW = prepared.sw * ratio;
  const drawH = prepared.sh * ratio;
  const dx = W - W * 0.026 - drawW;
  const dy = H * 0.028;
  const cx = dx + drawW / 2;
  const cy = dy + drawH / 2;
  ctx.save();
  // Corner scrim — a soft elliptical wash, never a visible plate — that
  // guarantees contrast under the mark (especially its thin tagline and the
  // green emblem halves) on bright or colour-fighting artwork.
  const radius = Math.max(drawW, drawH) * 1.5;
  ctx.translate(cx, cy);
  ctx.scale(1.25, 1); // widen the wash to cover the near-square lockup evenly
  const scrim = ctx.createRadialGradient(0, 0, 0, 0, 0, radius);
  scrim.addColorStop(0, 'rgba(2, 12, 8, 0.62)');
  scrim.addColorStop(0.55, 'rgba(2, 12, 8, 0.34)');
  scrim.addColorStop(1, 'rgba(2, 12, 8, 0)');
  ctx.fillStyle = scrim;
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  // Layered dark shadows — a tight keyline pass hugging every stroke (keeps
  // the green emblem halves from melting into green artwork) plus a wide
  // soft pass for ambient separation; the final pass draws the crisp mark.
  ctx.save();
  ctx.shadowColor = 'rgba(2, 12, 8, 0.5)';
  ctx.shadowBlur = Math.max(4, drawH * 0.028);
  ctx.shadowOffsetY = 0;
  ctx.drawImage(prepared.source, prepared.sx, prepared.sy, prepared.sw, prepared.sh, dx, dy, drawW, drawH);
  ctx.shadowColor = 'rgba(2, 12, 8, 0.65)';
  ctx.shadowBlur = Math.max(10, drawH * 0.09);
  ctx.shadowOffsetY = Math.max(3, drawH * 0.025);
  ctx.drawImage(prepared.source, prepared.sx, prepared.sy, prepared.sw, prepared.sh, dx, dy, drawW, drawH);
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.drawImage(prepared.source, prepared.sx, prepared.sy, prepared.sw, prepared.sh, dx, dy, drawW, drawH);
  ctx.restore();
}

/** Hand-drawn safety net used only when the template asset fails to load. */
function drawFallbackBanner(
  ctx: CanvasRenderingContext2D,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  programName: string,
  logos: HTMLImageElement[]
) {
  const padX = bw * 0.06;
  const panelH = bh * 0.56;
  const y = by + bh * 0.24;
  const h = panelH;
  const x0 = bx + padX;
  const x1 = bx + bw - padX;
  const skew = bh * 0.09;
  ctx.save();
  // Contact shadow.
  ctx.save();
  try { ctx.filter = `blur(${bh * 0.05}px)`; } catch { /* noop */ }
  ctx.fillStyle = 'rgba(2, 12, 8, 0.5)';
  ctx.beginPath();
  ctx.moveTo(x0 + skew + bw * 0.008, y + bh * 0.07);
  ctx.lineTo(x1 + skew + bw * 0.008, y + bh * 0.07);
  ctx.lineTo(x1 - skew + bw * 0.008, y + h + bh * 0.07);
  ctx.lineTo(x0 - skew + bw * 0.008, y + h + bh * 0.07);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
  // Emerald glass body (parallelogram).
  const body = ctx.createLinearGradient(x0, y, x1, y + h);
  body.addColorStop(0, 'rgba(8, 46, 34, 0.97)');
  body.addColorStop(0.5, 'rgba(16, 76, 52, 0.95)');
  body.addColorStop(1, 'rgba(5, 30, 23, 0.98)');
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.moveTo(x0 + skew, y);
  ctx.lineTo(x1 + skew, y);
  ctx.lineTo(x1 - skew, y + h);
  ctx.lineTo(x0 - skew, y + h);
  ctx.closePath();
  ctx.fill();
  // Gold bevelled frame (outer + inner seam).
  ctx.strokeStyle = goldLinearGradient(ctx, x0, y, x1, y + h);
  ctx.lineWidth = bh * 0.014;
  ctx.beginPath();
  ctx.moveTo(x0 + skew, y);
  ctx.lineTo(x1 + skew, y);
  ctx.lineTo(x1 - skew, y + h);
  ctx.lineTo(x0 - skew, y + h);
  ctx.closePath();
  ctx.stroke();
  ctx.strokeStyle = 'rgba(90, 58, 8, 0.6)';
  ctx.lineWidth = bh * 0.004;
  ctx.beginPath();
  ctx.moveTo(x0 + skew - bh * 0.012, y - bh * 0.012);
  ctx.lineTo(x1 + skew + bh * 0.012, y - bh * 0.012);
  ctx.lineTo(x1 - skew + bh * 0.012, y + h + bh * 0.012);
  ctx.lineTo(x0 - skew + bh * 0.012, y + h + bh * 0.012);
  ctx.closePath();
  ctx.stroke();
  ctx.restore();
  // Content on the fallback panel.
  const nameCx = (x0 + x1) / 2 + bw * 0.06;
  const nameCy = y + h * 0.5;
  drawProgramName(ctx, programName, nameCx, nameCy, (x1 - x0) * 0.52, bh * 0.185, bh * 0.095);
  if (logos.length) {
    // Transparent logos stacked on the left glass of the fallback panel.
    drawTransparentLogos(ctx, logos, x0 + bw * 0.028, y + h * 0.12, bw * 0.2, h * 0.76);
  }
}

/**
 * Compose the full 16:9 social cover (default 1920×1080): the program artwork
 * fills the frame edge-to-edge and the client's broadcast banner template is
 * overlaid carrying the program name and both transparent logos. Returns the
 * canvas.
 */
export async function composeSocialCover16x9(input: SocialCoverInput): Promise<HTMLCanvasElement> {
  const W = input.width ?? 1920;
  const H = input.height ?? 1080;

  // Make sure the Persian webfont is ready before rasterising any text.
  try {
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      await document.fonts.ready;
    }
  } catch {
    /* fall back to whatever font is available */
  }

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('امکان آماده‌سازی بوم گرافیکی برای انتشار وجود ندارد');

  // ── 1. Background: the program artwork fills the whole 16:9 frame. ──
  let coverDrawn = false;
  if (input.cover) {
    try {
      coverDrawn = drawCoverFill(ctx, input.cover, W, H);
    } catch {
      coverDrawn = false;
    }
  }
  if (!coverDrawn) drawBrandBackground(ctx, W, H);

  // ── 2. Banner geometry: the client's template, wide and anchored low. ──
  const bw = W * 0.86;
  const bh = bw / TEMPLATE_ASPECT;
  const bx = (W - bw) / 2;
  const by = H * 0.935 - bh; // bottom margin ≈ 6.5% of the frame height

  // Gentle darkening only around the banner zone keeps busy artwork from
  // fighting the overlay while the photo itself stays fully visible.
  const fade = ctx.createLinearGradient(0, by - bh * 0.35, 0, H);
  fade.addColorStop(0, 'rgba(3, 20, 15, 0)');
  fade.addColorStop(0.45, 'rgba(3, 20, 15, 0.26)');
  fade.addColorStop(1, 'rgba(3, 20, 15, 0.55)');
  ctx.fillStyle = fade;
  ctx.fillRect(0, by - bh * 0.35, W, H - (by - bh * 0.35));

  // ── 2.5 The app's own main logo (بانک رسانه) — top-right brand mark. ──
  // Drawn before the banner so the film reel and glass panel stay pristine;
  // the mark itself lives in the top-right corner, far above the banner.
  try {
    const appLogo = await loadAppLogo();
    if (appLogo) drawAppBrandMark(ctx, appLogo, W, H);
  } catch {
    /* the brand mark is decorative — publishing must never break for it */
  }

  const logos: HTMLImageElement[] = [];
  if (input.programLogo) logos.push(input.programLogo);
  if (input.organizationLogo) logos.push(input.organizationLogo);

  // ── 3. The client's banner template over the artwork. ──
  const template = await loadBannerTemplate();
  if (template) {
    drawTemplateShadow(ctx, template, bx, by, bw, bh);
    ctx.drawImage(template, bx, by, bw, bh);
  } else {
    drawFallbackBanner(ctx, bx, by, bw, bh, input.programName, logos);
    return canvas;
  }

  // ── 4. Program name on the main hero panel (clean dark-glass zone). ──
  const titleCx = bx + ((TEMPLATE.title.x0 + TEMPLATE.title.x1) / 2) * bw;
  const titleCy = by + 0.53 * bh;
  const titleMaxW = (TEMPLATE.title.x1 - TEMPLATE.title.x0) * bw * 0.88;
  drawProgramName(ctx, input.programName, titleCx, titleCy, titleMaxW, bh * 0.23, bh * 0.105);

  // ── 5. Both transparent logos stacked on the panel's left glass zone. ──
  const zoneX = bx + TEMPLATE.logoZone.x0 * bw;
  const zoneY = by + TEMPLATE.logoZone.y0 * bh;
  const zoneW = (TEMPLATE.logoZone.x1 - TEMPLATE.logoZone.x0) * bw;
  const zoneH = (TEMPLATE.logoZone.y1 - TEMPLATE.logoZone.y0) * bh;
  drawTransparentLogos(ctx, logos, zoneX, zoneY, zoneW, zoneH);

  return canvas;
}

/** Convenience: compose and return a JPEG data URL (used by the direct-send flow). */
export async function composeSocialCoverDataUrl(input: SocialCoverInput, quality = 0.92): Promise<string> {
  const canvas = await composeSocialCover16x9(input);
  return canvas.toDataURL('image/jpeg', quality);
}
