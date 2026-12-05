'use client';

/**
 * 16:9 social cover composer — بانک رسانه.
 *
 * The client's own broadcast banner template (emerald glass panels, gold
 * bevelled frame, looping film strip) is overlaid on the program artwork:
 *   • the artwork fills the whole 16:9 canvas edge-to-edge,
 *   • the client's banner template PNG is drawn over the lower part of the
 *     frame (transparent asset, ~92% of the width, anchored near the bottom),
 *   • the program name is typeset on the main glass panel,
 *   • both logos (program + organization) sit on the gold-framed shard at
 *     the left end of the banner,
 *   • everything else (post description) stays as the caption text below
 *     the image in the published post — it is not baked into the artwork.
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
  /** Left gold-framed glass shard — the natural logo slot. */
  shard: { x0: 0.119, y0: 0.251, x1: 0.316, y1: 0.909 },
  /** Clean dark-glass area of the main hero panel — the title zone. */
  title: { x0: 0.290, y0: 0.250, x1: 0.811, y1: 0.700 },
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

/** Draw one logo contained inside a padded box, preserving its aspect, with
 * a soft drop shadow so even light logos read on the frosted plate. */
function drawLogoContained(
  ctx: CanvasRenderingContext2D,
  logo: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number
) {
  const pad = Math.min(w, h) * 0.15;
  const boxW = w - pad * 2;
  const boxH = h - pad * 2;
  if (boxW <= 4 || boxH <= 4) return;
  const ratio = Math.min(boxW / logo.naturalWidth, boxH / logo.naturalHeight);
  const drawW = logo.naturalWidth * ratio;
  const drawH = logo.naturalHeight * ratio;
  const dx = x + (w - drawW) / 2;
  const dy = y + (h - drawH) / 2;
  ctx.save();
  ctx.shadowColor = 'rgba(8, 30, 22, 0.45)';
  ctx.shadowBlur = Math.max(4, Math.min(w, h) * 0.06);
  ctx.shadowOffsetY = Math.max(2, Math.min(w, h) * 0.02);
  ctx.drawImage(logo, dx, dy, drawW, drawH);
  ctx.restore();
}

/** Both logos stacked on the banner's left glass shard: light frosted glass
 * parallelograms — echoing the template's own shard language — guarantee any
 * logo colour reads, with a thin gold keyline like the template's trims. */
function drawLogoStack(
  ctx: CanvasRenderingContext2D,
  logos: HTMLImageElement[],
  cx: number,
  cy: number,
  maxW: number,
  maxH: number,
  keyline: number
) {
  const list = logos.filter((logo) => logo && logo.naturalWidth > 0);
  if (!list.length) return;
  const gap = maxH * 0.07;
  let plateH = (maxH - gap * (list.length - 1)) / list.length;
  if (list.length === 1) plateH = Math.min(plateH, maxH * 0.58);
  const plateW = Math.min(maxW * 0.86, Math.max(plateH * 1.6, maxW * 0.62));
  // Italic lean matching the template's shards: top edge shifted right.
  const skew = plateH * 0.2;
  const totalH = list.length * plateH + (list.length - 1) * gap;
  const topY = cy - totalH / 2;
  list.forEach((logo, index) => {
    const y = topY + index * (plateH + gap);
    const x = cx - plateW / 2;
    ctx.save();
    // Light frosted-glass parallelogram — lifts dark logos and mirrors the
    // template's pale glass shards.
    const body = ctx.createLinearGradient(x, y, x, y + plateH);
    body.addColorStop(0, 'rgba(238, 249, 242, 0.90)');
    body.addColorStop(1, 'rgba(210, 234, 220, 0.84)');
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.moveTo(x + skew, y);
    ctx.lineTo(x + plateW + skew, y);
    ctx.lineTo(x + plateW - skew, y + plateH);
    ctx.lineTo(x - skew, y + plateH);
    ctx.closePath();
    ctx.fill();
    // Diagonal glass sheen sweeping across the plate — reads as frosted glass,
    // not flat matte.
    ctx.save();
    ctx.clip();
    const sheen = ctx.createLinearGradient(x, y, x + plateW, y + plateH);
    sheen.addColorStop(0, 'rgba(255, 255, 255, 0)');
    sheen.addColorStop(0.42, 'rgba(255, 255, 255, 0.30)');
    sheen.addColorStop(0.58, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = sheen;
    ctx.fillRect(x - skew, y, plateW + skew * 2, plateH);
    ctx.restore();
    // Soft shadow beneath the plate for separation.
    ctx.shadowColor = 'rgba(1, 10, 7, 0.4)';
    ctx.shadowBlur = keyline * 6;
    ctx.shadowOffsetY = keyline * 2;
    ctx.strokeStyle = 'rgba(0,0,0,0)';
    ctx.stroke();
    ctx.shadowColor = 'transparent';
    // Thin metallic-gold keyline echoing the template's trims.
    ctx.strokeStyle = goldLinearGradient(ctx, x, y, x + plateW, y + plateH);
    ctx.lineWidth = keyline;
    ctx.beginPath();
    ctx.moveTo(x + skew, y);
    ctx.lineTo(x + plateW + skew, y);
    ctx.lineTo(x + plateW - skew, y + plateH);
    ctx.lineTo(x - skew, y + plateH);
    ctx.closePath();
    ctx.stroke();
    // Rim light along the top edge — the template's glass panels all carry
    // this specular top highlight.
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
    ctx.lineWidth = Math.max(1.2, keyline * 0.6);
    ctx.beginPath();
    ctx.moveTo(x + skew + keyline, y + keyline * 0.7);
    ctx.lineTo(x + plateW + skew - keyline, y + keyline * 0.7);
    ctx.stroke();
    ctx.restore();
    drawLogoContained(ctx, logo, x, y, plateW, plateH);
  });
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
    drawLogoStack(ctx, logos, x0 + bw * 0.115, nameCy, bw * 0.15, h * 0.72, Math.max(1.5, bh * 0.004));
  }
}

/**
 * Compose the full 16:9 social cover (default 1920×1080): the program artwork
 * fills the frame edge-to-edge and the client's broadcast banner template is
 * overlaid carrying the program name and both logos. Returns the canvas.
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
  const bw = W * 0.92;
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

  // ── 5. Both logos on the gold-framed glass shard at the left end. ──
  const shardCx = bx + ((TEMPLATE.shard.x0 + TEMPLATE.shard.x1) / 2) * bw;
  const shardCy = by + ((TEMPLATE.shard.y0 + TEMPLATE.shard.y1) / 2) * bh;
  const shardW = (TEMPLATE.shard.x1 - TEMPLATE.shard.x0) * bw * 0.94;
  const shardH = (TEMPLATE.shard.y1 - TEMPLATE.shard.y0) * bh * 0.92;
  drawLogoStack(ctx, logos, shardCx, shardCy, shardW, shardH, Math.max(1.5, bh * 0.0042));

  return canvas;
}

/** Convenience: compose and return a JPEG data URL (used by the direct-send flow). */
export async function composeSocialCoverDataUrl(input: SocialCoverInput, quality = 0.92): Promise<string> {
  const canvas = await composeSocialCover16x9(input);
  return canvas.toDataURL('image/jpeg', quality);
}
