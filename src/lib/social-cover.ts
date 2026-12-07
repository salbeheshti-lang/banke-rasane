'use client';

/**
 * 16:9 social cover composer — بانک رسانه.
 *
 * The approved image treatment is retained: original programme artwork,
 * translucent glass highlights, the distinctive multilayer metallic-gold
 * frame, and the two official logos. Only the former banner and programme-name
 * overlay are removed. Legacy title/logo inputs are accepted but never drawn.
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

const FLOATING_FRAME_TEMPLATE_URL = '/social-banner-template.png';
let floatingFramePromise: Promise<HTMLImageElement | null> | null = null;

function loadFloatingFrameTemplate(): Promise<HTMLImageElement | null> {
  if (!floatingFramePromise) {
    floatingFramePromise = new Promise((resolve) => {
      if (typeof window === 'undefined') return resolve(null);
      const image = new window.Image();
      image.onload = () => resolve(image.naturalWidth > 0 ? image : null);
      image.onerror = () => resolve(null);
      image.src = FLOATING_FRAME_TEMPLATE_URL;
    });
  }
  return floatingFramePromise;
}

/**
 * Reuse the approved emerald/gold floating frame and film-strip architecture.
 * The central glass banner is punched out so the programme photograph remains
 * unobstructed; only its sculptural frame, diagonal layers and film strip stay.
 */
async function drawFloatingGlassFrame(ctx: CanvasRenderingContext2D, W: number, H: number): Promise<boolean> {
  const template = await loadFloatingFrameTemplate();
  if (!template) return false;
  const frameW = Math.round(W * 0.72);
  const frameH = Math.round(frameW * template.naturalHeight / template.naturalWidth);
  const layer = document.createElement('canvas');
  layer.width = frameW;
  layer.height = frameH;
  const layerCtx = layer.getContext('2d');
  if (!layerCtx) return false;
  layerCtx.drawImage(template, 0, 0, frameW, frameH);
  layerCtx.globalCompositeOperation = 'destination-out';
  layerCtx.beginPath();
  layerCtx.moveTo(frameW * (430 / 2474), frameH * (184 / 695));
  layerCtx.lineTo(frameW * (2135 / 2474), frameH * (194 / 695));
  layerCtx.lineTo(frameW * (1888 / 2474), frameH * (452 / 695));
  layerCtx.lineTo(frameW * (286 / 2474), frameH * (444 / 695));
  layerCtx.closePath();
  layerCtx.fill();
  layerCtx.globalCompositeOperation = 'source-over';

  const left = W - frameW;
  const top = H * 0.54;
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.46)';
  ctx.shadowBlur = H * 0.018;
  ctx.shadowOffsetY = H * 0.012;
  ctx.drawImage(layer, left, top, frameW, frameH);
  ctx.restore();
  return true;
}

/** The app's own main logo (بانک رسانه) seated in the cover's footer lockup. */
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

/** Seat one prepared mark directly on the artwork: dark marks first get the
 * broadcast light-lift (a wide faint radial wash plus a soft white silhouette
 * glow hugging the mark — calibrated so it reads as light separation, never a
 * cheap halo ring), then a soft dark drop shadow separates every mark from
 * the photo and the footer scrim. */
function seatMark(
  ctx: CanvasRenderingContext2D,
  item: PreparedLogo,
  dx: number,
  dy: number,
  drawW: number,
  drawH: number
) {
  ctx.save();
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
    // far-offset shadow; only the glow lands on the cover).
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
  ctx.shadowColor = 'rgba(2, 12, 8, 0.5)';
  ctx.shadowBlur = Math.max(5, drawH * 0.09);
  ctx.shadowOffsetY = Math.max(2, drawH * 0.03);
  ctx.drawImage(item.source, item.sx, item.sy, item.sw, item.sh, dx, dy, drawW, drawH);
  ctx.restore();
}

/** A tiny bevelled gold diamond — the precious separator between the brand
 * marks, cut from the banner's own gold frame language. */
function drawGoldDiamond(ctx: CanvasRenderingContext2D, cx: number, cy: number, side: number) {
  if (side < 2) return;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(Math.PI / 4);
  const half = side / 2;
  ctx.shadowColor = 'rgba(2, 12, 8, 0.6)';
  ctx.shadowBlur = side * 0.38;
  ctx.shadowOffsetY = side * 0.14;
  ctx.fillStyle = goldLinearGradient(ctx, -half, -half, half, half);
  ctx.fillRect(-half, -half, side, side);
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.strokeStyle = 'rgba(255, 248, 214, 0.85)';
  ctx.lineWidth = Math.max(0.8, side * 0.08);
  ctx.strokeRect(-half, -half, side, side);
  ctx.restore();
}

/** The footer brand lockup: every mark drawn at the SAME visual height
 * (equal size, optically capped for ultra-wide wordmarks), side by side and
 * precisely centred on the artwork — separated by bevelled gold diamonds and
 * seated on a soft elliptical scrim (never a plate) so the whole row stays
 * crisp over any photo. The row is anchored to `bottomY` (its lowest edge)
 * and, should it ever grow past `maxTotalW` (e.g. a third program mark
 * joining the two brand marks), the whole row scales down as one so it stays
 * centred and clear of the banner's hanging film tail. */
function drawBottomBrandLockup(
  ctx: CanvasRenderingContext2D,
  marks: (PreparedLogo | null)[],
  cx: number,
  bottomY: number,
  markH: number,
  maxTotalW: number
) {
  const valid = marks.filter((m): m is PreparedLogo => m !== null && m.sw > 1 && m.sh > 1);
  if (!valid.length || markH < 6) return;
  const maxW = markH * 2.9;
  const sizes = valid.map((m) => {
    const aspect = m.sw / m.sh;
    let h = markH;
    let w = aspect * h;
    if (w > maxW) {
      w = maxW;
      h = w / aspect;
    }
    return { m, w, h };
  });
  let diamond = markH * 0.17;
  let gap = markH * 0.42;
  let totalW =
    sizes.reduce((sum, s) => sum + s.w, 0) + (sizes.length - 1) * (gap * 2 + diamond);
  // Keep the two-logo row within the inner gold frame. Scaling everything
  // as one keeps both official marks optically equal.
  if (maxTotalW > 0 && totalW > maxTotalW) {
    const scale = maxTotalW / totalW;
    markH *= scale;
    diamond *= scale;
    gap *= scale;
    for (const s of sizes) {
      s.w *= scale;
      s.h *= scale;
    }
    totalW *= scale;
  }
  const cy = bottomY - markH / 2;
  // Soft elliptical scrim under the whole row — guaranteed contrast without
  // ever drawing a visible plate. Flat enough that its faint upper fringe
  // never muddies the gold frame just above the row.
  const rx = totalW / 2 + markH * 0.55;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, (markH * 0.77) / rx);
  const scrim = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  scrim.addColorStop(0, 'rgba(2, 12, 8, 0.46)');
  scrim.addColorStop(0.6, 'rgba(2, 12, 8, 0.24)');
  scrim.addColorStop(1, 'rgba(2, 12, 8, 0)');
  ctx.fillStyle = scrim;
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  // Marks and separators, laid out left → right.
  let x = cx - totalW / 2;
  sizes.forEach((s, i) => {
    seatMark(ctx, s.m, x, cy - s.h / 2, s.w, s.h);
    x += s.w;
    if (i < sizes.length - 1) {
      drawGoldDiamond(ctx, x + gap + diamond / 2, cy, diamond);
      x += gap * 2 + diamond;
    }
  });
}

/**
 * Compose the approved 16:9 programme image: original artwork, multilayer
 * metallic-gold glass frame and the two official logos. No banner or
 * programme-name lettering is drawn on the image.
 */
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
    try { coverDrawn = drawCoverFill(ctx, input.cover, W, H); } catch { coverDrawn = false; }
  }
  if (!coverDrawn) drawBrandBackground(ctx, W, H);

  // A restrained lower glass shadow keeps both official logos legible without
  // covering the programme artwork or introducing a banner/title.
  const footerFade = ctx.createLinearGradient(0, H * 0.72, 0, H);
  footerFade.addColorStop(0, 'rgba(2, 14, 10, 0)');
  footerFade.addColorStop(1, 'rgba(2, 14, 10, 0.64)');
  ctx.fillStyle = footerFade;
  ctx.fillRect(0, H * 0.72, W, H * 0.28);

  // Preserve the approved floating emerald-glass / gold-frame / film-strip
  // structure while removing only its central banner panel and title.
  const frameDrawn = await drawFloatingGlassFrame(ctx, W, H);
  if (!frameDrawn) {
    // Minimal gold-glass fallback if the official transparent frame asset fails.
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(W * 0.36, H * 0.60);
    ctx.lineTo(W * 0.99, H * 0.62);
    ctx.lineTo(W * 0.90, H * 0.91);
    ctx.lineTo(W * 0.30, H * 0.88);
    ctx.closePath();
    ctx.lineWidth = H * 0.012;
    ctx.strokeStyle = goldLinearGradient(ctx, W * 0.3, H * 0.6, W, H * 0.92);
    ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
    ctx.shadowBlur = H * 0.02;
    ctx.stroke();
    ctx.restore();
  }

  // Exactly two official logos, equal-height and side-by-side beneath the
  // floating frame on the lower-right; no programme logo or programme name.
  let appMark: PreparedLogo | null = null;
  try {
    const appLogo = await loadAppLogo();
    if (appLogo) appMark = prepareLogo(appLogo);
  } catch { /* keep the post available if an optional asset cannot load */ }
  const organizationMark = input.organizationLogo ? prepareLogo(input.organizationLogo) : null;
  drawBottomBrandLockup(
    ctx,
    [appMark, organizationMark],
    W * 0.78,
    H * 0.975,
    H * 0.068,
    W * 0.28,
  );

  return canvas;
}

/** Convenience: compose and return a JPEG data URL (used by the direct-send flow). */
export async function composeSocialCoverDataUrl(input: SocialCoverInput, quality = 0.92): Promise<string> {
  const canvas = await composeSocialCover16x9(input);
  return canvas.toDataURL('image/jpeg', quality);
}
