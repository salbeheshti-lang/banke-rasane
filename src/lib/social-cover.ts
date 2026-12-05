'use client';

/**
 * Cinematic 16:9 social cover composer — بانک رسانه.
 *
 * Faithfully recreates the client's broadcast-style lower-third banner:
 *   • layered emerald glass panels cascading to the left,
 *   • a 3D beveled metallic gold frame along the bottom and right edges,
 *   • a looping gold film strip — real frame segments, evenly spaced
 *     sprocket perforations, per-segment metallic shading — emerging from
 *     behind the panel,
 *   • anamorphic starburst lens flares with radial bloom,
 *   • contact shadows that stack every layer with depth,
 *   • the program name in the hero glass panel,
 *   • both logos (program + organization) on readable backing plates in
 *     gold-framed glass chips,
 * all layered over the program artwork which fills the full 16:9 canvas.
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

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

/** Multi-stop metallic gold gradient (near-white gold → amber → deep bronze). */
function goldLinearGradient(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
  const grad = ctx.createLinearGradient(x0, y0, x1, y1);
  grad.addColorStop(0, '#FFF3C4');
  grad.addColorStop(0.16, '#F5C542');
  grad.addColorStop(0.34, '#FFE08A');
  grad.addColorStop(0.52, '#E9B843');
  grad.addColorStop(0.72, '#B8860B');
  grad.addColorStop(0.88, '#8C6511');
  grad.addColorStop(1, '#5C400A');
  return grad;
}

/** Draw the media cover-fit into the full canvas. */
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

/** Soft blurred contact shadow beneath a rounded rectangle. */
function drawContactShadow(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  blur: number,
  alpha: number,
  offsetX = 10,
  offsetY = 16
) {
  ctx.save();
  try {
    ctx.filter = `blur(${blur}px)`;
  } catch {
    /* crisp shadow fallback */
  }
  ctx.fillStyle = `rgba(2, 12, 8, ${alpha})`;
  roundRectPath(ctx, x + offsetX, y + offsetY, w, h, r);
  ctx.fill();
  ctx.restore();
}

/** Emerald glass panel with a thin gold keyline edge option (the reference
 *  stacked panels carry their own gold edges). */
function drawGlassPanel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  options: { rotate?: number; alpha?: number; goldEdge?: boolean } = {}
) {
  const alpha = options.alpha ?? 1;
  ctx.save();
  if (options.rotate) {
    ctx.translate(x + w / 2, y + h / 2);
    ctx.rotate(options.rotate);
    ctx.translate(-(x + w / 2), -(y + h / 2));
  }
  const body = ctx.createLinearGradient(x, y, x + w * 0.5, y + h);
  body.addColorStop(0, `rgba(10, 58, 42, ${0.9 * alpha})`);
  body.addColorStop(0.5, `rgba(13, 68, 50, ${0.82 * alpha})`);
  body.addColorStop(1, `rgba(5, 32, 24, ${0.92 * alpha})`);
  ctx.fillStyle = body;
  roundRectPath(ctx, x, y, w, h, radius);
  ctx.fill();
  ctx.strokeStyle = `rgba(122, 205, 165, ${0.4 * alpha})`;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  if (options.goldEdge) {
    ctx.strokeStyle = goldLinearGradient(ctx, x, y, x + w, y + h);
    ctx.lineWidth = 2.5;
    roundRectPath(ctx, x, y, w, h, radius);
    ctx.stroke();
  }
  // Specular highlight catching the top edge.
  ctx.strokeStyle = `rgba(232, 255, 244, ${0.42 * alpha})`;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x + radius, y + 1.5);
  ctx.lineTo(x + w - radius, y + 1.5);
  ctx.stroke();
  // Reflected light along the bottom.
  ctx.strokeStyle = `rgba(167, 243, 208, ${0.18 * alpha})`;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + radius, y + h - 1.5);
  ctx.lineTo(x + w - radius, y + h - 1.5);
  ctx.stroke();
  ctx.restore();
}

/** Main hero glass panel: glossy emerald glass with multi-band sheen streaks. */
function drawMainPanel(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  ctx.save();
  const body = ctx.createLinearGradient(x, y, x + w, y + h);
  body.addColorStop(0, 'rgba(8, 46, 34, 0.97)');
  body.addColorStop(0.36, 'rgba(13, 62, 46, 0.94)');
  body.addColorStop(0.56, 'rgba(19, 80, 48, 0.95)');
  body.addColorStop(0.8, 'rgba(12, 58, 44, 0.95)');
  body.addColorStop(1, 'rgba(6, 34, 26, 0.98)');
  ctx.fillStyle = body;
  roundRectPath(ctx, x, y, w, h, 20);
  ctx.fill();
  ctx.save();
  roundRectPath(ctx, x, y, w, h, 20);
  ctx.clip();
  // Layered diagonal sheen bands — soft, wide and narrow alternating.
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(-0.42);
  const streaks: Array<[number, number, number]> = [
    [-h * 0.62, 130, 0.075],   // wide soft band
    [h * 0.18, 54, 0.085],     // brighter narrow band
    [h * 0.52, 26, 0.12],      // crisp specular line
    [h * 1.3, 170, 0.05],      // distant soft band
  ];
  for (const [offset, barWidth, alpha] of streaks) {
    ctx.fillStyle = `rgba(255, 255, 255, ${alpha})`;
    ctx.fillRect(offset, -w * 0.6, barWidth, w * 2.4);
  }
  // Emerald-tinted glass reflection.
  ctx.fillStyle = 'rgba(78, 220, 166, 0.07)';
  ctx.fillRect(h * 0.78, -w * 0.6, 210, w * 2.4);
  ctx.restore();
  // Inner bottom shadow for depth.
  const innerShadow = ctx.createLinearGradient(0, y + h - 56, 0, y + h);
  innerShadow.addColorStop(0, 'rgba(0, 0, 0, 0)');
  innerShadow.addColorStop(1, 'rgba(0, 0, 0, 0.28)');
  ctx.fillStyle = innerShadow;
  ctx.fillRect(x, y + h - 56, w, 56);
  // Bright top inner edge.
  ctx.strokeStyle = 'rgba(232, 255, 244, 0.55)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x + 22, y + 3);
  ctx.lineTo(x + w - 22, y + 3);
  ctx.stroke();
  // Reflected light line at the bottom.
  ctx.strokeStyle = 'rgba(167, 243, 208, 0.28)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + 30, y + h - 4);
  ctx.lineTo(x + w - 30, y + h - 4);
  ctx.stroke();
  // Rim light down the left and right inner edges.
  ctx.strokeStyle = 'rgba(167, 243, 208, 0.16)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + 4, y + 30);
  ctx.lineTo(x + 4, y + h - 30);
  ctx.moveTo(x + w - 4, y + 30);
  ctx.lineTo(x + w - 4, y + h - 30);
  ctx.stroke();
  ctx.restore();
  ctx.restore();
}

/**
 * 3D beveled gold frame: bronze extrusion behind the panel, bright gold bands
 * along the bottom and right edges with light/dark bevel edge lines, a thin
 * gold trim along the top, and a specular sweep on the band.
 */
function drawGoldFrame(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  const bandH = 24;
  const bandW = 24;

  // 1) Extrusion behind the panel — visible along the bottom and right.
  ctx.save();
  const extrusion = ctx.createLinearGradient(x, y + h, x + w + 12, y + h + 15);
  extrusion.addColorStop(0, '#7A5A0E');
  extrusion.addColorStop(0.5, '#5E4409');
  extrusion.addColorStop(1, '#3A2A06');
  ctx.fillStyle = extrusion;
  roundRectPath(ctx, x + 12, y + 15, w, h, 20);
  ctx.fill();
  ctx.restore();

  // 2) Bright beveled band along the bottom edge.
  ctx.save();
  const bottomBand = ctx.createLinearGradient(0, y + h, 0, y + h + bandH);
  bottomBand.addColorStop(0, '#FFF3C4');
  bottomBand.addColorStop(0.3, '#F5C542');
  bottomBand.addColorStop(0.62, '#C89016');
  bottomBand.addColorStop(1, '#6B4A0A');
  ctx.strokeStyle = bottomBand;
  ctx.lineWidth = bandH;
  ctx.lineCap = 'butt';
  ctx.beginPath();
  ctx.moveTo(x + 4, y + h + bandH / 2 - 1);
  ctx.lineTo(x + w + 8, y + h + bandH / 2 - 1);
  ctx.stroke();
  // Bevel edge lines: bright inner edge, dark outer edge.
  ctx.strokeStyle = 'rgba(255, 250, 224, 0.9)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + 4, y + h + 0.5);
  ctx.lineTo(x + w + 8, y + h + 0.5);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(58, 42, 6, 0.85)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + 4, y + h + bandH - 0.5);
  ctx.lineTo(x + w + 8, y + h + bandH - 0.5);
  ctx.stroke();
  // Long specular sweep along the band — polished metal feel.
  const sweep = ctx.createLinearGradient(x + 30, 0, x + w, 0);
  sweep.addColorStop(0, 'rgba(255, 255, 240, 0.4)');
  sweep.addColorStop(0.45, 'rgba(255, 255, 240, 0)');
  sweep.addColorStop(0.75, 'rgba(255, 255, 240, 0.28)');
  sweep.addColorStop(1, 'rgba(255, 255, 240, 0)');
  ctx.fillStyle = sweep;
  ctx.fillRect(x + 20, y + h + 1.5, w - 10, bandH - 3);
  ctx.restore();

  // 3) Bright beveled band along the right edge.
  ctx.save();
  const rightBand = ctx.createLinearGradient(x + w, 0, x + w + bandW, 0);
  rightBand.addColorStop(0, '#FFF3C4');
  rightBand.addColorStop(0.3, '#F5C542');
  rightBand.addColorStop(0.62, '#A97B0B');
  rightBand.addColorStop(1, '#523A06');
  ctx.strokeStyle = rightBand;
  ctx.lineWidth = bandW;
  ctx.beginPath();
  ctx.moveTo(x + w + bandW / 2 - 1, y + 4);
  ctx.lineTo(x + w + bandW / 2 - 1, y + h + 8);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255, 250, 224, 0.9)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + w + 0.5, y + 4);
  ctx.lineTo(x + w + 0.5, y + h + 8);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(58, 42, 6, 0.85)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + w + bandW - 0.5, y + 4);
  ctx.lineTo(x + w + bandW - 0.5, y + h + 8);
  ctx.stroke();
  ctx.restore();

  // 4) Corner joint: a machined miter where the two beveled bands meet.
  ctx.save();
  const corner = ctx.createRadialGradient(x + w + 2, y + h + 2, 2, x + w + 2, y + h + 2, 26);
  corner.addColorStop(0, '#FFF7D6');
  corner.addColorStop(0.45, '#FFE08A');
  corner.addColorStop(0.8, '#C89016');
  corner.addColorStop(1, 'rgba(138, 100, 16, 0)');
  ctx.fillStyle = corner;
  ctx.beginPath();
  ctx.arc(x + w + 2, y + h + 2, 26, 0, Math.PI * 2);
  ctx.fill();
  // Diagonal miter seam across the corner — light catches the joint.
  const miter = ctx.createLinearGradient(x + w - 6, y + h - 6, x + w + bandW + 6, y + h + bandH + 6);
  miter.addColorStop(0, 'rgba(255, 250, 224, 0)');
  miter.addColorStop(0.5, 'rgba(255, 250, 224, 0.95)');
  miter.addColorStop(1, 'rgba(255, 250, 224, 0)');
  ctx.strokeStyle = miter;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(x + w - 4, y + h - 4);
  ctx.lineTo(x + w + bandW + 4, y + h + bandH + 4);
  ctx.stroke();
  ctx.restore();

  // 5) Thin gold trim along the top edge with a small specular dot.
  ctx.save();
  const topTrim = ctx.createLinearGradient(x, 0, x + w, 0);
  topTrim.addColorStop(0, 'rgba(232, 194, 82, 0.55)');
  topTrim.addColorStop(0.22, '#E8C252');
  topTrim.addColorStop(0.6, '#D4A017');
  topTrim.addColorStop(1, 'rgba(139, 100, 12, 0.5)');
  ctx.strokeStyle = topTrim;
  ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.moveTo(x + 24, y - 4);
  ctx.lineTo(x + w - 24, y - 4);
  ctx.stroke();
  // Subtle trim on the left edge.
  ctx.strokeStyle = 'rgba(232, 194, 82, 0.45)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x - 2, y + 24);
  ctx.lineTo(x - 2, y + h - 24);
  ctx.stroke();
  ctx.restore();
}

interface ReelPoint {
  x: number;
  y: number;
  nx: number;
  ny: number;
  theta: number;
}

/**
 * The looping gold film strip on the right side — one continuous metallic
 * ribbon along an elliptical arc, nearly as tall as the banner itself like
 * the reference: it emerges from behind the panel's right end, rises over
 * the top, sweeps down the right side and tucks back behind the bottom-right
 * corner. Perspective foreshortening (full face at the right arc, edge-on at
 * the top and bottom) plus fixed-interval dark frame windows, proportional
 * rounded sprocket perforations and a specular shimmer following the light
 * give the ribbon its dimensional curl.
 */
function drawFilmReel(ctx: CanvasRenderingContext2D, cx: number, cy: number, rx: number, ry: number) {
  const startTheta = (200 * Math.PI) / 180;         // upper-left entry, hidden behind the panel
  const endTheta = ((360 + 160) * Math.PI) / 180;   // lower-left exit, hidden behind the panel
  const steps = 520;

  // Dense raw samples along the ellipse with unit normals.
  const raw: ReelPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const theta = startTheta + (endTheta - startTheta) * (i / steps);
    const px = cx + rx * Math.cos(theta);
    const py = cy + ry * Math.sin(theta);
    let tx = -rx * Math.sin(theta);
    let ty = ry * Math.cos(theta);
    const len = Math.hypot(tx, ty) || 1;
    tx /= len;
    ty /= len;
    raw.push({ x: px, y: py, nx: -ty, ny: tx, theta });
  }

  // Arc-length table for perfectly even spacing.
  const cum: number[] = [0];
  for (let i = 1; i < raw.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(raw[i].x - raw[i - 1].x, raw[i].y - raw[i - 1].y));
  }
  const total = cum[cum.length - 1];

  const pointAt = (d: number): ReelPoint => {
    let i = 1;
    while (i < cum.length - 1 && cum[i] < d) i++;
    const t0 = cum[i - 1];
    const t1 = cum[i];
    const f = t1 > t0 ? Math.min(1, Math.max(0, (d - t0) / (t1 - t0))) : 0;
    const a = raw[i - 1];
    const b = raw[i];
    return {
      x: a.x + (b.x - a.x) * f,
      y: a.y + (b.y - a.y) * f,
      nx: a.nx + (b.nx - a.nx) * f,
      ny: a.ny + (b.ny - a.ny) * f,
      theta: a.theta + (b.theta - a.theta) * f,
    };
  };

  // Fixed light direction (from upper-left).
  const lightX = -0.44;
  const lightY = -0.9;

  // Strip half-width: perspective foreshortening around the loop (full face
  // where the strip crosses the horizontal axis, edge-on at the top/bottom)
  // with a gentle taper toward the receding ends.
  const halfAtP = (p: ReelPoint, t: number) => {
    const face = Math.pow(Math.abs(Math.cos(p.theta)), 0.75);
    const taper = 0.62 + 0.38 * Math.sqrt(Math.sin(Math.PI * Math.min(1, Math.max(0, (t - 0.02) / 0.96))) || 0);
    return (18 + 30 * face) * taper;
  };

  // Full-width quad of the ribbon between two arc positions.
  const stripQuad = (d0: number, d1: number, spread0 = 1, spread1 = 1) => {
    const a = pointAt(d0);
    const b = pointAt(d1);
    const ha = halfAtP(a, d0 / total) * spread0;
    const hb = halfAtP(b, d1 / total) * spread1;
    ctx.beginPath();
    ctx.moveTo(a.x + a.nx * ha, a.y + a.ny * ha);
    ctx.lineTo(b.x + b.nx * hb, b.y + b.ny * hb);
    ctx.lineTo(b.x - b.nx * hb, b.y - b.ny * hb);
    ctx.lineTo(a.x - a.nx * ha, a.y - a.ny * ha);
    ctx.closePath();
  };

  // Narrow band hugging one edge of the ribbon (for the specular shimmer).
  const edgeBand = (d0: number, d1: number, side: 1 | -1, inner: number, outer: number) => {
    const a = pointAt(d0);
    const b = pointAt(d1);
    const ha = halfAtP(a, d0 / total);
    const hb = halfAtP(b, d1 / total);
    ctx.beginPath();
    ctx.moveTo(a.x + side * a.nx * ha * outer, a.y + side * a.ny * ha * outer);
    ctx.lineTo(b.x + side * b.nx * hb * outer, b.y + side * b.ny * hb * outer);
    ctx.lineTo(b.x + side * b.nx * hb * inner, b.y + side * b.ny * hb * inner);
    ctx.lineTo(a.x + side * a.nx * ha * inner, a.y + side * a.ny * ha * inner);
    ctx.closePath();
  };

  // Continuous edge polyline for the crisp highlight strokes.
  const traceEdge = (side: 1 | -1) => {
    ctx.beginPath();
    for (let i = 0; i < raw.length; i += 4) {
      const s = raw[i];
      const h = halfAtP(s, cum[i] / total);
      const X = s.x + side * s.nx * h;
      const Y = s.y + side * s.ny * h;
      if (i === 0) ctx.moveTo(X, Y);
      else ctx.lineTo(X, Y);
    }
  };

  // 1. Soft contact shadow anchoring the ribbon to the artwork.
  ctx.save();
  try {
    ctx.filter = 'blur(9px)';
  } catch {
    /* crisp fallback */
  }
  ctx.fillStyle = 'rgba(2, 12, 8, 0.45)';
  ctx.save();
  ctx.translate(8, 14);
  stripQuad(0, total);
  ctx.fill();
  ctx.restore();
  ctx.restore();

  ctx.save();
  // 2. One continuous metallic body — the ribbon never breaks.
  ctx.fillStyle = goldLinearGradient(ctx, cx - rx, cy - ry, cx + rx * 0.85, cy + ry);
  stripQuad(0, total);
  ctx.fill();
  // Full outline so the ribbon separates from busy artwork.
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(64, 44, 8, 0.55)';
  stripQuad(0, total);
  ctx.stroke();

  // Continuous edge lines: bright light-facing rim, dark inner rim.
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = 'rgba(255, 240, 196, 0.85)';
  traceEdge(1);
  ctx.stroke();
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(58, 40, 8, 0.65)';
  traceEdge(-1);
  ctx.stroke();

  // 3. Dark film-frame windows at fixed arc-length intervals, with a gentle
  //    alternating rhythm like real exposed film.
  const windowEvery = 96;
  const windowLen = 62;
  let windowIndex = 0;
  for (let d = 26; d + windowLen < total - 22; d += windowEvery) {
    ctx.fillStyle = windowIndex % 2 === 0 ? 'rgba(16, 11, 5, 0.7)' : 'rgba(30, 20, 8, 0.62)';
    windowIndex++;
    stripQuad(d, d + windowLen, 0.44, 0.44);
    ctx.fill();
    // Faint emulsion glow inside each window.
    const glow = pointAt(d + windowLen / 2);
    const gh = halfAtP(glow, (d + windowLen / 2) / total) * 0.38;
    const emulsion = ctx.createLinearGradient(glow.x - gh, glow.y - gh, glow.x + gh, glow.y + gh);
    emulsion.addColorStop(0, 'rgba(232, 194, 82, 0.18)');
    emulsion.addColorStop(1, 'rgba(232, 194, 82, 0)');
    ctx.fillStyle = emulsion;
    stripQuad(d + 6, d + windowLen - 6, 0.36, 0.36);
    ctx.fill();
  }

  // 4. Evenly spaced rounded sprocket perforations along both edges — sized
  //    proportionally to the local ribbon width so they foreshorten with it.
  for (let d = 14; d < total - 10; d += 36) {
    const p = pointAt(d);
    const h = halfAtP(p, d / total);
    const angle = Math.atan2(-p.nx, p.ny);
    const holeW = 11 + h * 0.19;
    const holeH = 7 + h * 0.12;
    for (const sign of [1, -1] as const) {
      const hx = p.x + sign * p.nx * h * 0.7;
      const hy = p.y + sign * p.ny * h * 0.7;
      ctx.save();
      ctx.translate(hx, hy);
      ctx.rotate(angle);
      ctx.fillStyle = 'rgba(15, 10, 5, 0.95)';
      roundRectPath(ctx, -holeW / 2, -holeH / 2, holeW, holeH, 2.6);
      ctx.fill();
      ctx.restore();
    }
  }

  // 5. Specular shimmer following the light around the curve.
  for (let d = 6; d < total - 26; d += 26) {
    const p = pointAt(d + 13);
    const nLen = Math.hypot(p.nx, p.ny) || 1;
    const dot = (p.nx / nLen) * lightX + (p.ny / nLen) * lightY;
    const side: 1 | -1 = dot > 0 ? 1 : -1;
    const strength = Math.min(1, Math.abs(dot));
    ctx.fillStyle = `rgba(255, 246, 210, ${0.1 + 0.38 * strength})`;
    edgeBand(d, d + 26, side, 0.52, 0.88);
    ctx.fill();
  }
  ctx.restore();
}

/** Anamorphic starburst lens flare: bloom glow, 4-point star, hot core,
 *  and an optional wide horizontal streak like cinema anamorphics. */
function drawFlare(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, intensity: number, anamorphic = false) {
  ctx.save();
  const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 2.4);
  glow.addColorStop(0, `rgba(255, 246, 214, ${0.85 * intensity})`);
  glow.addColorStop(0.35, `rgba(255, 215, 120, ${0.32 * intensity})`);
  glow.addColorStop(1, 'rgba(255, 215, 120, 0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(cx, cy, size * 2.4, 0, Math.PI * 2);
  ctx.fill();
  if (anamorphic) {
    // Wide horizontal streak.
    const streak = ctx.createLinearGradient(cx - size * 3.4, cy, cx + size * 3.4, cy);
    streak.addColorStop(0, 'rgba(255, 240, 200, 0)');
    streak.addColorStop(0.5, `rgba(255, 248, 225, ${0.5 * intensity})`);
    streak.addColorStop(1, 'rgba(255, 240, 200, 0)');
    ctx.fillStyle = streak;
    ctx.fillRect(cx - size * 3.4, cy - size * 0.07, size * 6.8, size * 0.14);
  }
  ctx.translate(cx, cy);
  for (const rot of [0, Math.PI / 2]) {
    ctx.save();
    ctx.rotate(rot);
    const star = ctx.createLinearGradient(0, -size, 0, size);
    star.addColorStop(0, 'rgba(255, 250, 230, 0)');
    star.addColorStop(0.5, `rgba(255, 252, 240, ${0.95 * intensity})`);
    star.addColorStop(1, 'rgba(255, 250, 230, 0)');
    ctx.fillStyle = star;
    ctx.beginPath();
    ctx.moveTo(0, -size);
    ctx.quadraticCurveTo(size * 0.13, 0, 0, size);
    ctx.quadraticCurveTo(-size * 0.13, 0, 0, -size);
    ctx.fill();
    ctx.restore();
  }
  ctx.fillStyle = `rgba(255, 255, 250, ${0.95 * intensity})`;
  ctx.beginPath();
  ctx.arc(0, 0, size * 0.13, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** Gold-framed glass chips holding the two logos, stacked on the left.
 *  Each logo sits on a light backing plate so dark marks stay readable. */
function drawLogoChips(
  ctx: CanvasRenderingContext2D,
  logos: HTMLImageElement[],
  x: number,
  centerY: number,
  w: number,
  chipH: number,
  gap: number
) {
  if (!logos.length) return;
  const totalH = logos.length * chipH + (logos.length - 1) * gap;
  let cy = centerY - totalH / 2;
  for (const logo of logos) {
    ctx.save();
    // Contact shadow stacking the chip onto the artwork.
    drawContactShadow(ctx, x, cy, w, chipH, 16, 10, 0.32, 6, 9);
    const body = ctx.createLinearGradient(x, cy, x, cy + chipH);
    body.addColorStop(0, 'rgba(8, 44, 33, 0.94)');
    body.addColorStop(1, 'rgba(5, 28, 22, 0.97)');
    ctx.fillStyle = body;
    roundRectPath(ctx, x, cy, w, chipH, 16);
    ctx.fill();
    // Beveled gold border with bright and dark edge lines.
    ctx.strokeStyle = goldLinearGradient(ctx, x, cy, x + w, cy + chipH);
    ctx.lineWidth = 3;
    roundRectPath(ctx, x, cy, w, chipH, 16);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255, 250, 224, 0.55)';
    ctx.lineWidth = 1;
    roundRectPath(ctx, x + 3, cy + 3, w - 6, chipH - 6, 13);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(46, 32, 6, 0.6)';
    ctx.lineWidth = 1;
    roundRectPath(ctx, x - 1.5, cy - 1.5, w + 3, chipH + 3, 17);
    ctx.stroke();
    // Top specular.
    ctx.strokeStyle = 'rgba(232, 255, 244, 0.35)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x + 18, cy + 3);
    ctx.lineTo(x + w - 18, cy + 3);
    ctx.stroke();
    // Light backing plate — guarantees logo readability.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
    roundRectPath(ctx, x + 8, cy + 8, w - 16, chipH - 16, 11);
    ctx.fill();
    ctx.strokeStyle = 'rgba(122, 205, 165, 0.25)';
    ctx.lineWidth = 1;
    roundRectPath(ctx, x + 8, cy + 8, w - 16, chipH - 16, 11);
    ctx.stroke();
    // Logo contain-fit inside the plate.
    const pad = 17;
    const scale = Math.min((w - pad * 2) / logo.naturalWidth, (chipH - pad * 2) / logo.naturalHeight);
    const lw = Math.max(1, logo.naturalWidth * scale);
    const lh = Math.max(1, logo.naturalHeight * scale);
    ctx.drawImage(logo, x + (w - lw) / 2, cy + (chipH - lh) / 2, lw, lh);
    ctx.restore();
    cy += chipH + gap;
  }
}

/** Program name, auto-fitted, with an optional balanced second line. */
function drawProgramName(ctx: CanvasRenderingContext2D, rawName: string, cx: number, cy: number, maxW: number) {
  const family = 'Vazirmatn, Tahoma, sans-serif';
  const name = String(rawName || 'برنامه منتخب').replace(/\s+/g, ' ').trim() || 'برنامه منتخب';
  const measure = (text: string, size: number) => {
    ctx.font = `bold ${size}px ${family}`;
    return ctx.measureText(text).width;
  };
  const fitSize = (text: string, start: number, min: number) => {
    let size = start;
    while (size > min && measure(text, size) > maxW) size -= 2;
    return size;
  };

  let lines: string[] = [name];
  let size = fitSize(name, 84, 46);
  if (measure(name, size) > maxW && name.includes(' ')) {
    // Balance the name across two lines, then fit both at a shared size.
    const words = name.split(' ');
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
      lines = [bestSplit[0], bestSplit[1]];
      size = Math.min(fitSize(lines[0], 62, 40), fitSize(lines[1], 62, 40));
    }
  }

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.62)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 3;
  ctx.fillStyle = '#FFFEF8';
  const lineH = size * 1.16;
  const startY = cy - (lines.length - 1) * (lineH / 2);
  ctx.font = `bold ${size}px ${family}`;
  lines.forEach((line, index) => ctx.fillText(line, cx, startY + index * lineH));
  ctx.restore();
}

/**
 * Compose the full 16:9 social cover (default 1920×1080): program artwork as a
 * full-bleed background, the cinematic lower-third banner with the program
 * name and both logos, and cinematic flares. Returns the canvas.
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

  const scale = W / 1920;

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

  // Gradients guarantee the banner reads on any artwork, however busy.
  const fade = ctx.createLinearGradient(0, H * 0.4, 0, H);
  fade.addColorStop(0, 'rgba(3, 20, 15, 0)');
  fade.addColorStop(0.55, 'rgba(3, 20, 15, 0.4)');
  fade.addColorStop(1, 'rgba(3, 20, 15, 0.66)');
  ctx.fillStyle = fade;
  ctx.fillRect(0, H * 0.4, W, H * 0.6);
  const top = ctx.createLinearGradient(0, 0, 0, H * 0.2);
  top.addColorStop(0, 'rgba(3, 20, 15, 0.3)');
  top.addColorStop(1, 'rgba(3, 20, 15, 0)');
  ctx.fillStyle = top;
  ctx.fillRect(0, 0, W, H * 0.2);

  // ── 2. The cinematic banner group, tilted slightly upward to the right. ──
  ctx.save();
  ctx.translate(W * 0.512, H * 0.712);
  ctx.rotate((-4 * Math.PI) / 180);
  ctx.scale(scale, scale);

  // Local geometry (in 1920-wide design units).
  const panelX = -455;
  const panelY = -102;
  const panelW = 880;
  const panelH = 204;
  const chipX = -800;
  const chipW = 300;
  const chipH = 94;
  const chipGap = 16;

  // 2a. Soft elliptical vignette behind the whole banner — separates it from
  //     busy artwork and grounds the composition.
  ctx.save();
  ctx.translate(10, 18);
  ctx.scale(1, 0.3);
  const vignette = ctx.createRadialGradient(0, 0, 90, 0, 0, 1020);
  vignette.addColorStop(0, 'rgba(2, 14, 10, 0.44)');
  vignette.addColorStop(1, 'rgba(2, 14, 10, 0)');
  ctx.fillStyle = vignette;
  ctx.beginPath();
  ctx.arc(0, 0, 1020, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 2b. The film strip loop — drawn first so the panel occludes and shades
  //     its receding ends. Nearly as tall as the banner itself, like the
  //     reference design, rising well above the hero panel.
  drawFilmReel(ctx, 560, 0, 290, 225);

  // 2c. Cascading glass panels behind the main panel — the stack peeks to the
  //     lower-left like the reference, each shard carrying its own gold edge.
  drawGlassPanel(ctx, -845, -66, 780, 186, 20, { rotate: (-4.6 * Math.PI) / 180, alpha: 0.5, goldEdge: true });
  drawGlassPanel(ctx, -828, -82, 880, 192, 20, { rotate: (-2.8 * Math.PI) / 180, alpha: 0.64, goldEdge: true });
  drawGlassPanel(ctx, -812, -94, 960, 198, 20, { rotate: (-1.1 * Math.PI) / 180, alpha: 0.78, goldEdge: true });

  // 2d. Gold 3D extrusion + beveled frame, then the hero glass panel. The
  //     contact shadow stacks the whole banner onto the artwork.
  drawContactShadow(ctx, panelX, panelY, panelW, panelH, 20, 22, 0.4, 12, 18);
  drawGoldFrame(ctx, panelX, panelY, panelW, panelH);
  drawMainPanel(ctx, panelX, panelY, panelW, panelH);

  // 2e. Program name centered in the hero panel.
  drawProgramName(ctx, input.programName, panelX + panelW / 2 + 14, 0, panelW - 116);

  // 2f. Both logos in gold-framed glass chips on the left.
  const logos: HTMLImageElement[] = [];
  if (input.programLogo) logos.push(input.programLogo);
  if (input.organizationLogo) logos.push(input.organizationLogo);
  drawLogoChips(ctx, logos, chipX, 0, chipW, chipH, chipGap);

  // 2g. Cinematic anamorphic starburst flares.
  drawFlare(ctx, panelX + 10, panelY + panelH + 14, 46, 1, true);   // hero flare, bottom-left of the gold frame
  drawFlare(ctx, panelX - 4, 0, 15, 0.55);                          // glint on the left edge
  drawFlare(ctx, 560, -232, 22, 0.62);                              // sparkle on top of the film loop
  drawFlare(ctx, 848, -12, 14, 0.5);                                // glint on the loop's right arc
  drawFlare(ctx, panelX + panelW + 6, panelY + panelH + 6, 18, 0.7); // glint on the corner node
  drawFlare(ctx, panelX + panelW + 4, panelY - 6, 12, 0.45);        // glint on the right band's top cap

  ctx.restore();
  return canvas;
}

/** Convenience: compose and return a JPEG data URL (used by the direct-send flow). */
export async function composeSocialCoverDataUrl(input: SocialCoverInput, quality = 0.92): Promise<string> {
  const canvas = await composeSocialCover16x9(input);
  return canvas.toDataURL('image/jpeg', quality);
}
