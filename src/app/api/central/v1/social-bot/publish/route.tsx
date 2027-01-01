import { NextResponse } from 'next/server';
import { ImageResponse } from 'next/og';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { decryptSocialToken, getSocialEncryptionKey, socialTokenFingerprint } from '@/lib/central-social-crypto';
import { hasSocialPublishPermission } from '@/lib/social-publish-permissions';
import { presignB2 } from '@/lib/central-b2';
import { buildProgramPostText, buildSocialPublishCaption, SOCIAL_MEDIA_CAPTION_LIMIT, TELEGRAM_MESSAGE_LIMIT } from '@/lib/social-post-text';
import { fetchDirectImageOnEdge } from '@/lib/edge-image-fetch';
import { trimTransparentPngDataUrl } from '@/lib/trim-transparent-png';

export const dynamic = 'force-dynamic';

const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 12 * 1024 * 1024;
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
let brandedLogoTrimCache: { app: string; org: string; value: Promise<[{ dataUrl: string; width: number; height: number }, { dataUrl: string; width: number; height: number }]> } | null = null;
async function getTrimmedBrandedLogos(app: string, org: string) {
  if (brandedLogoTrimCache?.app === app && brandedLogoTrimCache.org === org) return brandedLogoTrimCache.value;
  let value: Promise<[{ dataUrl: string; width: number; height: number }, { dataUrl: string; width: number; height: number }]>;
  value = Promise.all([trimTransparentPngDataUrl(app), trimTransparentPngDataUrl(org)]) as Promise<[{ dataUrl: string; width: number; height: number }, { dataUrl: string; width: number; height: number }]>;
  value = value.catch((error) => { if (brandedLogoTrimCache?.value === value) brandedLogoTrimCache = null; throw error; });
  brandedLogoTrimCache = { app, org, value };
  return value;
}
function fail(error: string, status: number, retryAfter?: number) {
  const headers = new Headers({ 'Cache-Control': 'no-store, private' });
  if (retryAfter) headers.set('Retry-After', String(retryAfter));
  return NextResponse.json({ error }, { status, headers });
}
function buildSocialPostForRow(row: any, limit: number = TELEGRAM_MESSAGE_LIMIT): string {
  return buildProgramPostText({
    name: row.name, category: row.category, source: row.source, releaseYear: row.release_year, socialPost: row.socialPost, country: row.country,
    style: row.style, size: row.size, viewers: row.viewers, effects: row.effects, layout: row.layout,
    lighting: row.lighting, elements: row.elements, materials: row.materials, colors: row.colors,
    format: row.format, summary: row.summary, descriptionFa: row.descriptionFa, operationalCapacity: row.operational_capacity,
    imdb: row.imdb, wikipedia: row.wikipedia, youtube: row.youtube,
    tags: Array.isArray(row.tags) ? row.tags : (() => { try { return JSON.parse(row.tags || '[]'); } catch { return []; } })(),
  }, limit).text;
}
function toDataUrl(bytes: Uint8Array, mime: string) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return 'data:' + mime + ';base64,' + btoa(binary);
}
function parseDataImage(value: string): { bytes: Uint8Array; mime: string } | null {
  const match = value.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) return null;
  try {
    const binary = atob(match[2].replace(/\s/g, ''));
    if (!binary.length || binary.length > MAX_MEDIA_BYTES) return null;
    return { bytes: Uint8Array.from(binary, ch => ch.charCodeAt(0)), mime: match[1].toLowerCase() };
  } catch { return null; }
}
function detectStoredImageMime(bytes: Uint8Array, declared: string, fallback: string): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)) return 'image/png';
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF' &&
      new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  const candidates = [declared, fallback].map(value => String(value || '').split(';')[0].trim().toLowerCase());
  return candidates.find(value => IMAGE_MIMES.has(value)) || '';
}
async function readBounded(response: Response, maxBytes = MAX_MEDIA_BYTES, expectedMime = ''): Promise<{ bytes: Uint8Array; mime: string } | null> {
  if (!response.ok || !response.body) return null;
  const length = Number(response.headers.get('content-length') || 0);
  if (length > maxBytes) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch { return null; }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.byteLength; }
  const mime = detectStoredImageMime(bytes, response.headers.get('content-type') || '', expectedMime);
  if (!mime || !bytes.byteLength) return null;
  return { bytes, mime };
}
async function fetchSafeImage(value: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const data = parseDataImage(value);
  if (data) return data;
  try {
    const imported = await fetchDirectImageOnEdge(value, 6000);
    const mime = imported.mime.toLowerCase();
    const bytes = new Uint8Array(imported.buffer);
    if (!IMAGE_MIMES.has(mime) || bytes.byteLength <= 0 || bytes.byteLength > MAX_MEDIA_BYTES) return null;
    return { bytes, mime };
  } catch {
    return null;
  }
}
async function fetchB2Image(db: NonNullable<Awaited<ReturnType<typeof import('@/lib/central-d1').getCentralDatabase>>>, idOrKey: string) {
  const reject = (reason: string) => {
    console.warn('[central-social-cover] B2 programme image unavailable', { mediaId: idOrKey, reason });
    return null;
  };
  const media = await db.prepare("SELECT id, object_key, mime_type, size_bytes FROM media_objects WHERE (id = ? OR object_key = ?) AND media_type IN ('image','images') AND deleted_at IS NULL LIMIT 1")
    .bind(idOrKey, idOrKey).first<{ id: string; object_key: string; mime_type: string; size_bytes: number }>();
  if (!media) return reject('media-record-not-found');
  if (media.size_bytes <= 0 || media.size_bytes > MAX_SOURCE_IMAGE_BYTES || !IMAGE_MIMES.has(media.mime_type)) return reject('unsupported-media-metadata');
  const internalOnlyAttribution = await db.prepare(
    "SELECT 1 FROM media_attributions WHERE media_id = ? AND license_name = 'UNKNOWN — internal archive only; not licensed for redistribution' LIMIT 1",
  ).bind(media.id).first();
  // Internal-only reference images may remain in the decor archive, but they
  // must never be published as a public programme cover.
  if (internalOnlyAttribution) return reject('internal-only-attribution');
  let signed: string;
  try { signed = await presignB2('GET', media.object_key, '', '', 120); }
  catch { return reject('b2-signing-failed'); }
  const response = await fetch(signed, { signal: AbortSignal.timeout(6000), cache: 'no-store' }).catch(() => null);
  if (!response) return reject('b2-fetch-failed');
  if (!response.ok) return reject('b2-http-' + response.status);
  const image = await readBounded(response, MAX_SOURCE_IMAGE_BYTES, media.mime_type);
  if (!image) return reject('invalid-image-body-or-mime');
  if (image.bytes.byteLength !== media.size_bytes) return reject('size-mismatch');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', image.bytes.buffer as ArrayBuffer));
  const checksum = [...digest].map(v => v.toString(16).padStart(2, '0')).join('');
  const row = await db.prepare("SELECT checksum_sha256 FROM media_objects WHERE object_key = ?").bind(media.object_key).first<{ checksum_sha256: string }>();
  if (row?.checksum_sha256 && checksum !== row.checksum_sha256) return reject('checksum-mismatch');
  return image;
}
async function readBoundedVideo(response: Response): Promise<Uint8Array | null> {
  if (!response.ok || !response.body) return null;
  const mime = (response.headers.get('content-type') || '').split(';')[0].toLowerCase();
  if (mime !== 'video/mp4') return null;
  const length = Number(response.headers.get('content-length') || 0);
  if (length > MAX_VIDEO_BYTES) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_VIDEO_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } catch { return null; }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.byteLength; }
  return bytes;
}
function containsByteSequence(bytes: Uint8Array, needle: Uint8Array): boolean {
  if (!needle.length || needle.length > bytes.length) return false;
  const prefix = new Uint32Array(needle.length);
  for (let i = 1, matched = 0; i < needle.length; i++) {
    while (matched > 0 && needle[i] !== needle[matched]) matched = prefix[matched - 1];
    if (needle[i] === needle[matched]) matched += 1;
    prefix[i] = matched;
  }
  for (let i = 0, matched = 0; i < bytes.length; i++) {
    while (matched > 0 && bytes[i] !== needle[matched]) matched = prefix[matched - 1];
    if (bytes[i] === needle[matched]) matched += 1;
    if (matched === needle.length) return true;
  }
  return false;
}
async function fetchB2SocialVideo(db: NonNullable<Awaited<ReturnType<typeof import('@/lib/central-d1').getCentralDatabase>>>, id: string) {
  const media = await db.prepare(
    "SELECT object_key, mime_type, size_bytes, checksum_sha256 FROM media_objects WHERE id = ? AND media_type = 'social-videos' AND deleted_at IS NULL LIMIT 1",
  ).bind(id).first<{ object_key: string; mime_type: string; size_bytes: number; checksum_sha256: string }>();
  if (!media || !media.object_key.startsWith('media/social-videos/') || media.mime_type !== 'video/mp4' ||
      media.size_bytes <= 0 || media.size_bytes > MAX_VIDEO_BYTES || !/^[a-f0-9]{64}$/i.test(media.checksum_sha256 || '')) return null;
  const signed = await presignB2('GET', media.object_key, '', '', 120);
  const response = await fetch(signed, { signal: AbortSignal.timeout(30000), cache: 'no-store' }).catch(() => null);
  const bytes = response ? await readBoundedVideo(response) : null;
  if (!bytes || bytes.byteLength !== media.size_bytes || new TextDecoder().decode(bytes.subarray(4, 8)) !== 'ftyp') return null;
  const marker = new TextEncoder().encode('bankresaneh-social-v1');
  if (!containsByteSequence(bytes, marker)) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer));
  const checksum = [...digest].map(v => v.toString(16).padStart(2, '0')).join('');
  if (checksum !== media.checksum_sha256) return null;
  return bytes;
}
async function fetchStaticAsset(path: string, baseUrl: string): Promise<Response> {
  const assetUrl = new URL(path, baseUrl);
  let response: Response | null = null;
  try {
    const env = getCloudflareContext().env as { ASSETS?: { fetch: (request: Request) => Promise<Response> } };
    if (env.ASSETS) response = await env.ASSETS.fetch(new Request(assetUrl, { signal: AbortSignal.timeout(8000) }));
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error('brand_asset_timeout:' + path);
  }
  // The fallback uses the actual Worker origin, but is bounded so a static
  // asset stall cannot leave a publish attempt stuck in cover generation.
  if (!response?.ok) response = await fetch(assetUrl, { signal: AbortSignal.timeout(8000), cache: 'no-store' }).catch(error => {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error('brand_asset_timeout:' + path);
    return null;
  });
  if (!response?.ok) throw new Error('brand_asset_unavailable:' + path + ':' + (response?.status || 'network'));
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > 8 * 1024 * 1024) throw new Error('brand_asset_too_large:' + path);
  return response;
}
async function loadStaticAsset(path: string, mime: string, baseUrl: string) {
  const response = await fetchStaticAsset(path, baseUrl);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.byteLength) throw new Error('brand_asset_empty:' + path);
  if (bytes.byteLength > 8 * 1024 * 1024) throw new Error('brand_asset_too_large:' + path);
  return toDataUrl(bytes, mime);
}
async function createBrandedCover(db: NonNullable<Awaited<ReturnType<typeof getCentralDatabase>>>, show: any, baseUrl: string, width = 960, height = 540, preferredArtworkReference = '', onProgress?: (stage: string, details?: string) => Promise<void>): Promise<{ bytes: Uint8Array; mime: string; artworkSource: string }> {
  let artwork: { bytes: Uint8Array; mime: string } | null = null;
  let artworkSource = 'default-no-programme-image';
  const candidates: string[] = [];
  const rawProgramImages = show.program_images ?? show.programImages ?? show.program_image ?? show.programImage;
  const parseImageList = (value: unknown): string[] => {
    let parsed: unknown = value;
    if (typeof value === 'string' && value.trim()) {
      try { parsed = JSON.parse(value); } catch { parsed = value.trim(); }
    }
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    return entries.flatMap((item): string[] => {
      if (typeof item === 'string' && item.trim()) return [item.trim()];
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const record = item as Record<string, unknown>;
        const reference = [record.url, record.src, record.reference, record.mediaUrl, record.media_url, record.id]
          .find(candidate => typeof candidate === 'string' && candidate.trim());
        return typeof reference === 'string' ? [reference.trim()] : [];
      }
      return [];
    });
  };
  const mediaReferenceId = (value: string): string => {
    const trimmed = value.trim();
    if (/^[0-9a-f-]{36}$/i.test(trimmed)) return trimmed;
    try {
      const parsed = new URL(trimmed, baseUrl);
      const match = parsed.pathname.match(/\/api\/media\/([0-9a-f-]{36})\/?$/i);
      return match?.[1] || '';
    } catch { return ''; }
  };
  const programCandidates = parseImageList(rawProgramImages);
  const decorCandidates = parseImageList(show.images);
  await onProgress?.('resolve-artwork-start', 'program_candidates=' + programCandidates.length + '; decor_candidates=' + decorCandidates.length);
  const persistedCoverReference = typeof show.cover_image === 'string' ? show.cover_image.trim() : '';
  const loadArtworkCandidate = async (candidate: string) => {
    const mediaId = mediaReferenceId(candidate);
    if (mediaId || candidate.startsWith('media/')) return fetchB2Image(db, mediaId || candidate);
    if (candidate.startsWith('/')) return fetchSafeImage(new URL(candidate, baseUrl).toString());
    // At publish time only direct image URLs are fetched. Web-page scraping and
    // multi-provider image resolution belong to import/research, not a time-
    // sensitive publish request.
    return fetchSafeImage(candidate);
  };

  // An explicit primary-cover selection is authoritative. Bound the fallback
  // list so stale gallery URLs cannot serially consume the Worker request
  // budget (older records can contain 5 programme + 8 decor references).
  const galleryReferenceSet = new Set([...programCandidates, ...decorCandidates]);
  const requestedOrSavedCover = preferredArtworkReference || persistedCoverReference;
  const preferred = galleryReferenceSet.has(requestedOrSavedCover) ? requestedOrSavedCover : '';
  const legacyImageKey = typeof show.image_key === 'string' ? show.image_key.trim() : '';
  const candidateRows = [
    ...(preferred ? [{ reference: preferred, source: 'selected-primary-cover' }] : []),
    ...programCandidates.slice(0, 2).map(reference => ({ reference, source: 'program-gallery' })),
    ...(legacyImageKey ? [{ reference: legacyImageKey, source: 'legacy-image-key' }] : []),
    ...decorCandidates.slice(0, 1).map(reference => ({ reference, source: 'decor-gallery-fallback' })),
  ];
  const uniqueCandidates = [...new Map(candidateRows.map(item => [item.reference, item])).values()].slice(0, 4);
  for (let index = 0; index < uniqueCandidates.length; index += 1) {
    const candidate = uniqueCandidates[index];
    await onProgress?.('resolve-artwork-candidate-start', 'candidate=' + (index + 1) + '/' + uniqueCandidates.length + '; source=' + candidate.source);
    try {
      artwork = await loadArtworkCandidate(candidate.reference);
      if (artwork) artworkSource = candidate.source;
    } catch { artwork = null; }
    await onProgress?.('resolve-artwork-candidate-complete', 'candidate=' + (index + 1) + '/' + uniqueCandidates.length + '; found=' + Boolean(artwork));
    if (artwork) break;
  }

  // Resolve the canonical archive route as a final source of truth. This mode
  // is restricted to programme artwork and never reads the decor gallery.
  if (!artwork) {
    try {
      const imageUrl = new URL('/api/central/v1/shows/' + encodeURIComponent(String(show.num)) + '/image?kind=program', baseUrl);
      const response = await fetch(imageUrl, { signal: AbortSignal.timeout(6000), cache: 'no-store' }).catch(() => null);
      if (response?.ok) {
        const resolved = await readBounded(response, MAX_SOURCE_IMAGE_BYTES, response.headers.get('content-type') || '');
        if (resolved) { artwork = resolved; artworkSource = 'archive-program-image-route'; }
      }
    } catch { /* preserve fail-closed behavior below */ }
  }

  // If the record says a programme image exists but every reference is broken,
  // fail closed instead of silently publishing the no-image template.
  if (!artwork && (programCandidates.length > 0 || decorCandidates.length > 0 || (typeof show.image_key === 'string' && show.image_key.trim()))) {
    throw new Error('programme_artwork_unavailable');
  }
  await onProgress?.('resolve-artwork-complete', 'source=' + artworkSource + '; bytes=' + (artwork?.bytes.byteLength || 0));

  // Compose real programme artwork and the image-less fallback through the same
  // official cover renderer so the published image always carries the gold frame
  // and the two official logos. Only the fallback receives the programme name.
  const artworkData = artwork ? toDataUrl(artwork.bytes, artwork.mime) : '';
  await onProgress?.('load-brand-assets-start');
  const [appLogoSource, orgLogoSource, fontResponse] = await Promise.all([
    loadStaticAsset('/banke-rasane-logo.png', 'image/png', baseUrl),
    loadStaticAsset('/client-logo-white.png', 'image/png', baseUrl),
    fetchStaticAsset('/fonts/social-cover-vazirmatn-bold-v1.ttf', baseUrl),
  ]);
  await onProgress?.('load-brand-assets-complete');
  if (!fontResponse.ok) throw new Error('brand_font_unavailable');
  const fontBytes = new Uint8Array(await fontResponse.arrayBuffer());
  if (fontBytes.byteLength > 8 * 1024 * 1024) throw new Error('brand_font_too_large');
  const fontSignature = [...fontBytes.subarray(0, 4)].map(value => value.toString(16).padStart(2, '0')).join('');
  if (fontSignature !== '00010000' && fontSignature !== '4f54544f' && fontSignature !== '74727565' && fontSignature !== '74797031') {
    throw new Error('brand_font_invalid_opentype_signature:' + (fontSignature || 'empty'));
  }
  const fontData = fontBytes.buffer.slice(fontBytes.byteOffset, fontBytes.byteOffset + fontBytes.byteLength);
  // Social publishing always uses the official organisation identity,
  // not the separately configurable report-export logo.
  // Crop transparent PNG canvas padding before placing the marks: zero CSS gap alone
  // still leaves a visible gap when the source files contain transparent margins.
  await onProgress?.('trim-logos-start');
  const [appMark, orgMark] = await getTrimmedBrandedLogos(appLogoSource, orgLogoSource);
  await onProgress?.('trim-logos-complete', 'app=' + appMark.width + 'x' + appMark.height + '; org=' + orgMark.width + 'x' + orgMark.height);
  const appLogo = appMark.dataUrl;
  const orgLogo = orgMark.dataUrl;
  const scale = width / (height > width ? 960 : 1280);
  const logoHeight = Math.max(1, Math.round(54 * scale));
  const appLogoWidth = Math.min(Math.round(150 * scale), Math.round(logoHeight * appMark.width / appMark.height));
  const orgLogoWidth = Math.min(Math.round(150 * scale), Math.round(logoHeight * orgMark.width / orgMark.height));

  const title = String(show.name || 'برنامه منتخب').slice(0, 160);
  const hasArtwork = Boolean(artworkData);
  await onProgress?.('render-cover-start', width + 'x' + height);
  const image = new ImageResponse(
    <div style={{ width: '100%', height: '100%', position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', background: hasArtwork ? '#101820' : 'linear-gradient(135deg, #08291e 0%, #0d7c4a 52%, #061a17 100%)', overflow: 'hidden', fontFamily: 'Vazirmatn' }}>
      {hasArtwork ? <img src={artworkData} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', opacity: 0.68, display: 'block' }} /> : null}
      {hasArtwork ? <img src={artworkData} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', display: 'block' }} /> : null}
      {!hasArtwork ? <div style={{ position: 'absolute', top: 0, bottom: 0, left: Math.round(width * 0.08), right: Math.round(width * 0.08), display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center', color: '#FFF3C4', fontSize: Math.round(Math.min(68, width * 0.07)), fontWeight: 700, lineHeight: 1.35, padding: 24 }}>{title}</div> : null}
      <div style={{ position: 'absolute', left: Math.round(width * 0.0073), top: Math.round(height * 0.013), right: Math.round(width * 0.0073), bottom: Math.round(height * 0.013), border: Math.max(2, Math.round(width * 0.003125)) + 'px solid #D6AE52', display: 'flex' }} />
      <div style={{ position: 'absolute', bottom: Math.round(18 * scale), left: 0, right: 0, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 0 }}>
        <img src={appLogo} style={{ width: appLogoWidth, height: logoHeight, objectFit: 'contain', display: 'block' }} />
        <img src={orgLogo} style={{ width: orgLogoWidth, height: logoHeight, objectFit: 'contain', display: 'block', marginLeft: 0 }} />
      </div>
    </div>,
    { width, height, fonts: [{ name: 'Vazirmatn', data: fontData, weight: 700, style: 'normal' }] },
  );
  const renderedBytes = new Uint8Array(await image.arrayBuffer());
  await onProgress?.('render-cover-complete', 'bytes=' + renderedBytes.byteLength);
  return { bytes: renderedBytes, mime: 'image/png', artworkSource };
}

export async function POST(request: Request) {
  const db = await (await import('@/lib/central-d1')).getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('احراز هویت لازم است', 401);
  let body: Record<string, unknown>;
  try {
    const value = await request.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('بدنه درخواست نامعتبر است', 400);
    body = value as Record<string, unknown>;
  } catch { return fail('بدنه درخواست نامعتبر است', 400); }
  if (Object.keys(body).some(key => !['platform', 'destination', 'showNums', 'coverImageReference', 'coverOrientation'].includes(key))) return fail('فقط پلتفرم، مقصد، شناسه برنامه‌ها، تصویر پوستر و قالب افقی یا عمودی پذیرفته می‌شود', 400);
  const requestedCoverImage = typeof body.coverImageReference === 'string' ? body.coverImageReference.trim() : '';
  if (body.coverOrientation !== undefined && !['landscape', 'portrait'].includes(String(body.coverOrientation))) return fail('قالب تصویر باید افقی یا عمودی باشد', 400);
  const coverOrientation = body.coverOrientation === 'portrait' ? 'portrait' : 'landscape';
  const platform = String(body.platform || '');
  const destination = String(body.destination || '');
  if (!['telegram', 'bale'].includes(platform) || !['official', 'personal'].includes(destination)) return fail('پلتفرم یا مقصد انتشار نامعتبر است', 400);
  const requestedNums = Array.isArray(body.showNums) ? body.showNums : [];
  const showNums = [...new Set(requestedNums.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 10);
  if (!showNums.length || showNums.length !== requestedNums.length) return fail('حداقل یک برنامه معتبر از آرشیو انتخاب کنید', 400);

  const permitted = await hasSocialPublishPermission(db, user, destination as 'personal' | 'official');
  if (!permitted) {
    return fail(destination === 'official'
      ? 'مالک سامانه هنوز مجوز انتشار در کانال رسمی سازمان را برای این حساب فعال نکرده است'
      : 'مالک سامانه هنوز مجوز انتشار در کانال شخصی را برای این حساب فعال نکرده است', 403);
  }

  let credential: any = null;
  if (destination === 'official') {
    credential = await db.prepare('SELECT platform, chat_id, token_ciphertext, token_iv, token_auth_tag, token_fingerprint FROM social_official_bot_credentials WHERE platform = ?').bind(platform).first();
  } else {
    credential = await db.prepare('SELECT * FROM social_bot_credentials WHERE user_id = ? AND platform = ? AND is_primary = 0').bind(user.id, platform).first();
    if (credential) {
      const official = await db.prepare('SELECT chat_id FROM social_official_bot_credentials WHERE platform = ?').bind(platform).first<{ chat_id: string }>();
      if (official && String(official.chat_id) === String(credential.chat_id)) return fail('کانال رسمی سازمان فقط از مسیر انتشار رسمی قابل استفاده است', 403);
    }
  }
  if (!credential) return fail(destination === 'official' ? 'توکن اصلی سازمان برای این پلتفرم تنظیم نشده است' : 'ابتدا ربات شخصی خود را تنظیم کنید', 404);

  const now = Math.floor(Date.now() / 1000);
  const minuteStart = Math.floor(now / 60) * 60;
  const dayStart = Math.floor(now / 86400) * 86400;
  const rate = await db.prepare(`INSERT INTO social_publish_rate_limits (user_id, window_start, window_count, day_start, day_count)
    VALUES (?, ?, 1, ?, 1)
    ON CONFLICT(user_id) DO UPDATE SET
      window_start=excluded.window_start,
      window_count=CASE WHEN social_publish_rate_limits.window_start=excluded.window_start THEN social_publish_rate_limits.window_count+1 ELSE 1 END,
      day_start=excluded.day_start,
      day_count=CASE WHEN social_publish_rate_limits.day_start=excluded.day_start THEN social_publish_rate_limits.day_count+1 ELSE 1 END
    WHERE (social_publish_rate_limits.window_start<>excluded.window_start OR social_publish_rate_limits.window_count<5)
      AND (social_publish_rate_limits.day_start<>excluded.day_start OR social_publish_rate_limits.day_count<50)
    RETURNING window_count, day_count`).bind(user.id, minuteStart, dayStart).first<{ window_count: number; day_count: number }>();
  if (!rate) {
    const current = await db.prepare('SELECT window_start, day_start, window_count, day_count FROM social_publish_rate_limits WHERE user_id = ?').bind(user.id)
      .first<{ window_start: number; day_start: number; window_count: number; day_count: number }>();
    const retry = current?.window_start === minuteStart && Number(current.window_count) >= 5
      ? minuteStart + 60 - now : dayStart + 86400 - now;
    return fail('سقف دفعات انتشار موقتاً پر شده است؛ کمی بعد دوباره تلاش کنید', 429, Math.max(1, retry));
  }

  const key = await getSocialEncryptionKey();
  if (!key) return fail('کلید رمزگذاری پایدار توکن‌های انتشار روی Worker تنظیم نشده است', 503);
  let token = '';
  try {
    token = await decryptSocialToken(String(credential.token_ciphertext), String(credential.token_iv), String(credential.token_auth_tag), key);
    const actualFingerprint = await socialTokenFingerprint(token);
    const storedFingerprint = String(credential.token_fingerprint || '');
    if (storedFingerprint && actualFingerprint !== storedFingerprint) throw new Error('fingerprint_mismatch');
    // Older explicitly configured official bots may predate fingerprint
    // storage. Backfill the fingerprint after successful authenticated
    // decryption; never reject the channel solely because its legacy value is blank.
    if (!storedFingerprint) {
      if (destination === 'official') {
        await db.prepare("UPDATE social_official_bot_credentials SET token_fingerprint = ? WHERE platform = ? AND token_fingerprint = ''")
          .bind(actualFingerprint, platform).run();
      } else {
        await db.prepare("UPDATE social_bot_credentials SET token_fingerprint = ? WHERE user_id = ? AND platform = ? AND token_fingerprint = ''")
          .bind(actualFingerprint, user.id, platform).run();
      }
    }
  } catch { return fail('بازیابی امن توکن ربات ناموفق بود؛ تنظیمات ربات را دوباره ذخیره کنید', 500); }

  const placeholders = showNums.map(() => '?').join(',');
  const rows = await db.prepare(`SELECT num, name, category, country, source, release_year, size, viewers, style, effects, layout, elements, materials, colors, lighting, summary, descriptionFa, format, operational_capacity, socialPost, imdb, wikipedia, youtube, tags, videos, program_images, images, decor_included, image_key, cover_image FROM shows WHERE num IN (${placeholders}) ORDER BY num`)
    .bind(...showNums).all<any>();
  if (!rows.results || rows.results.length !== showNums.length) return fail('یکی از برنامه‌های انتخاب‌شده دیگر در آرشیو وجود ندارد', 404);
  const posts = rows.results.map((row: any) => buildSocialPostForRow(row));
  let rawCaption = posts.join('\n\n').trim();
  if (!rawCaption) return fail('برای برنامه‌های انتخاب‌شده متن آماده انتشار در آرشیو وجود ندارد', 400);
  const signatureRow = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'social_publishing' LIMIT 1")
    .first<{ setting_json: string }>();
  let signatureSettings: Record<string, unknown> = {};
  try {
    const parsed = signatureRow?.setting_json ? JSON.parse(signatureRow.setting_json) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) signatureSettings = parsed;
  } catch { /* use safe defaults below */ }
  let publicUrl = new URL(request.url).origin;
  try {
    const configured = new URL(String(signatureSettings.publicUrl || ''));
    if (configured.protocol === 'https:' && !configured.username && !configured.password) {
      configured.hash = '';
      publicUrl = configured.toString();
    }
  } catch { /* the current Main Worker origin is the safe initial public URL */ }
  const hasImage = rows.results.length === 1;
  const captionLimit = hasImage ? SOCIAL_MEDIA_CAPTION_LIMIT : TELEGRAM_MESSAGE_LIMIT;
  const signatureText = typeof signatureSettings.signatureText === 'string' ? signatureSettings.signatureText : 'بانک رسانه | آرشیو تخصصی برنامه‌های تلویزیونی';
  const signatureLinkLabel = typeof signatureSettings.signatureLinkLabel === 'string' ? signatureSettings.signatureLinkLabel : 'مشاهدهٔ بانک رسانه';
  let linkedCaption = buildSocialPublishCaption(rawCaption, { publicUrl, signatureText, signatureLinkLabel });
  // Photo captions are shortened before sending so the platform's 1,024-character
  // limit is respected without rejecting a complete programme post.
  if (hasImage && linkedCaption.text.length > captionLimit) {
    const signatureLength = [signatureText.trim(), signatureLinkLabel.trim()].filter(Boolean).join(' — ').length;
    const bodyBudget = Math.max(180, captionLimit - signatureLength - 8);
    rawCaption = rows.results.map((row: any) => buildSocialPostForRow(row, bodyBudget)).join('\n\n').trim();
    linkedCaption = buildSocialPublishCaption(rawCaption, { publicUrl, signatureText, signatureLinkLabel });
  }
  const caption = platform === 'telegram' ? linkedCaption.html : linkedCaption.markdown;
  const captionPlainText = linkedCaption.text;
  if (requestedCoverImage) {
    if (rows.results.length !== 1) return fail('انتخاب تصویر پوستر فقط برای انتشار یک برنامه در هر نوبت مجاز است', 400);
    const parseStoredImages = (value: unknown): string[] => {
      if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
      if (typeof value !== 'string' || !value.trim()) return [];
      try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [value]; }
      catch { return [value]; }
    };
    const allowedCoverReferences = [
      ...parseStoredImages(rows.results[0].program_images),
      ...parseStoredImages(rows.results[0].images),
    ];
    const selectedExists = allowedCoverReferences.includes(requestedCoverImage);
    if (!selectedExists) return fail('تصویر انتخاب‌شده دیگر در گالری همین برنامه وجود ندارد؛ پنجره انتشار را تازه‌سازی کنید', 409);
  }
  let videoId: string | null = null;
  const videosByShow = rows.results.map((row: any) => {
    try { return Array.isArray(row.videos) ? row.videos : JSON.parse(row.videos || '[]'); } catch { return []; }
  });
  const videoReferences = videosByShow.flat().filter((value: unknown) => typeof value === 'string' && value.trim());
  if (videoReferences.length) {
    if (!hasImage || videoReferences.length !== 1) return fail('برای انتشار ویدئو، هر بار فقط یک برنامه و یک کلیپ انتخاب کنید', 400);
    const match = String(videoReferences[0]).match(/^\/api\/media\/([0-9a-f-]{36})$/i);
    if (!match) return fail('ویدئوی انتخاب‌شده باید از ویرایشگر ویدئوی برندشدهٔ نسخه مرکزی صادر شده باشد', 400);
    videoId = match[1];
  }
  if (captionPlainText.length > captionLimit) return fail('پس از کوتاه‌سازی ایمن، متن هنوز از سقف ' + captionLimit + ' نویسه بیشتر است؛ انتشار انجام نشد تا متن ناقص ارسال نشود', 400);

  const audit = await db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(user.id, user.username, 'publish_social_post_attempt', destination, showNums.join(','), 'platform=' + platform + '; destination=' + credential.chat_id + '; status=attempt', now).run() as { meta?: { last_row_id?: number } };
  const auditId = Number(audit.meta?.last_row_id || 0);
  if (!auditId) return fail('ثبت رویداد انتشار در گزارش امنیتی ناموفق بود؛ ارسال انجام نشد', 500);
  const markAudit = async (success: boolean, details: string, cancelled = false) => {
    const outcome = success ? 'success' : cancelled ? 'cancelled' : 'failed';
    const action = success ? 'publish_social_post' : cancelled ? 'publish_social_post_cancelled' : 'publish_social_post_failed';
    await db.prepare('UPDATE activity_log SET action = ?, details = ? WHERE id = ?')
      .bind(action,
        'platform=' + platform + '; destination=' + credential.chat_id + '; orientation=' + coverOrientation + '; shows=' + showNums.join(',') + '; status=' + outcome + '; ' + details, auditId).run().catch(() => {});
  };
  const markAuditStage = async (stage: string, details = '') => {
    await db.prepare('UPDATE activity_log SET details = ? WHERE id = ?')
      .bind('platform=' + platform + '; destination=' + credential.chat_id + '; orientation=' + coverOrientation + '; shows=' + showNums.join(',') + '; status=attempt; stage=' + stage + (details ? '; ' + details : ''), auditId).run().catch(() => {});
  };

  const apiBase = platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';
  let publishStage = 'verify-bot-token';
  try {
    const meResponse = await fetch(apiBase + '/bot' + token + '/getMe', { signal: AbortSignal.timeout(15000) });
    const me = await meResponse.json() as any;
    if (!me.ok || !me.result?.id) { await markAudit(false, 'invalid bot token'); return fail('توکن ربات دیگر معتبر نیست', 400); }
    publishStage = 'verify-channel';
    const chatResponse = await fetch(apiBase + '/bot' + token + '/getChat?chat_id=' + encodeURIComponent(String(credential.chat_id)), { signal: AbortSignal.timeout(15000) });
    const chat = await chatResponse.json() as any;
    if (!chat.ok || chat.result?.type !== 'channel') { await markAudit(false, 'destination not accessible'); return fail('دسترسی ربات به کانال مقصد تأیید نشد', 403); }
    publishStage = 'verify-channel-permissions';
    const memberResponse = await fetch(apiBase + '/bot' + token + '/getChatMember?chat_id=' + encodeURIComponent(String(credential.chat_id)) + '&user_id=' + encodeURIComponent(String(me.result.id)), { signal: AbortSignal.timeout(15000) });
    const member = await memberResponse.json() as any;
    if (!member.ok || !['administrator', 'creator'].includes(member.result?.status) || member.result?.can_post_messages === false) {
      await markAudit(false, 'bot lacks channel posting permission');
      return fail('ربات در کانال مقصد مجوز انتشار ندارد', 403);
    }

    let response: Response;
    let methodName: 'sendPhoto' | 'sendMessage' | 'sendMediaGroup';
    let coverSource = 'text-only';
    let coverByteLength = 0;
    let coverResolution = '';
    if (hasImage) {
      publishStage = 'create-official-cover';
      await markAuditStage(publishStage, 'video=' + Boolean(videoId));
      // Render portrait covers at a low-cost 360x640 from the start.
      // Satori's PNG renderer is CPU/memory intensive on tall canvases; avoid
      // the previous high-resolution first render and second full render retry.
      // The 9:16 aspect ratio and mobile-friendly output are preserved.
      // The same selected dimensions are used for both programme artwork and the branded no-image fallback.
      const coverDimensions = coverOrientation === 'portrait'
        ? { width: 360, height: 640 }
        : { width: 720, height: 405 };
      let coverResult = await createBrandedCover(db, rows.results[0], new URL(request.url).origin, coverDimensions.width, coverDimensions.height, requestedCoverImage || String(rows.results[0].cover_image || ''), async (stage, details = '') => {
        publishStage = 'create-official-cover:' + stage;
        await markAuditStage(publishStage, details + (details ? '; ' : '') + 'video=' + Boolean(videoId));
      });
      let cover = coverResult.bytes;
      let coverMime = coverResult.mime;
      coverSource = coverResult.artworkSource;
      coverResolution = coverDimensions.width + 'x' + coverDimensions.height;
      coverByteLength = cover.byteLength;
      if (cover.byteLength > MAX_MEDIA_BYTES) {
        // Only if the first image still exceeds 5 MiB, retry at 288x512 for portrait.
        // Re-render the complete branded composition while preserving the selected
        // aspect ratio and every brand element.
        const reducedDimensions = coverOrientation === 'portrait'
          ? { width: 288, height: 512 }
          : { width: 540, height: 304 };
        coverResult = await createBrandedCover(db, rows.results[0], new URL(request.url).origin, reducedDimensions.width, reducedDimensions.height, requestedCoverImage || String(rows.results[0].cover_image || ''), async (stage, details = '') => {
          publishStage = 'create-official-cover-retry:' + stage;
          await markAuditStage(publishStage, details + (details ? '; ' : '') + 'video=' + Boolean(videoId));
        });
        cover = coverResult.bytes;
        coverMime = coverResult.mime;
        coverSource = coverResult.artworkSource;
        coverResolution = reducedDimensions.width + 'x' + reducedDimensions.height;
        coverByteLength = cover.byteLength;
      }
      await markAuditStage(publishStage, 'image_bytes=' + coverByteLength + '; image_resolution=' + coverResolution + '; source=' + coverSource + '; video=' + Boolean(videoId));
      if (cover.byteLength > MAX_MEDIA_BYTES) {
        await markAudit(false, 'stage=create-official-cover; image_bytes=' + cover.byteLength + '; image_resolution=' + coverResolution + '; exceeds_5mb; source=' + coverSource);
        return fail(coverSource === 'default-no-programme-image'
          ? 'حجم کاور پیش‌فرض پس از کاهش اندازه هنوز از سقف ۵ مگابایت بیشتر است؛ ارسال انجام نشد'
          : 'حجم عکس اصلی برنامه بیش از ۵ مگابایت است؛ برای جلوگیری از تغییر کیفیت یا ظاهر عکس، انتشار انجام نشد', 413);
      }
      const coverExtension = coverMime === 'image/jpeg' ? 'jpg' : coverMime === 'image/webp' ? 'webp' : 'png';
      if (videoId) {
        publishStage = 'load-branded-video';
        const videoBytes = await fetchB2SocialVideo(db, videoId);
        if (!videoBytes) {
          await markAudit(false, 'branded video missing, too large or checksum mismatch');
          return fail('ویدئوی برندشده در B2 پیدا نشد یا تطبیق SHA-256 آن ناموفق بود؛ انتشار انجام نشد', 422);
        }
        const media = [
          { type: 'photo', media: 'attach://program_image', caption, ...(platform === 'telegram' ? { parse_mode: 'HTML' } : {}) },
          { type: 'video', media: 'attach://program_video', ...(platform === 'telegram' ? { supports_streaming: true } : {}) },
        ];
        publishStage = 'send-video-and-cover-to-platform';
        await markAuditStage(publishStage, 'image_bytes=' + coverByteLength + '; image_resolution=' + coverResolution + '; video_bytes=' + videoBytes.byteLength + '; method=sendMediaGroup');
        const form = new FormData();
        form.set('chat_id', String(credential.chat_id));
        form.set('media', JSON.stringify(media));
        form.set('program_video', new Blob([videoBytes.buffer as ArrayBuffer], { type: 'video/mp4' }), 'bankresaneh-social.mp4');
        form.set('program_image', new Blob([cover.buffer as ArrayBuffer], { type: coverMime }), 'bankresaneh-programme.' + coverExtension);
        response = await fetch(apiBase + '/bot' + token + '/sendMediaGroup', { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
        methodName = 'sendMediaGroup';
      } else {
        publishStage = 'send-photo-to-platform';
        await markAuditStage(publishStage, 'image_bytes=' + coverByteLength + '; image_resolution=' + coverResolution + '; method=sendPhoto');
        const form = new FormData();
        form.set('chat_id', String(credential.chat_id));
        form.set('photo', new Blob([cover.buffer as ArrayBuffer], { type: coverMime }), 'bankresaneh-programme.' + coverExtension);
        form.set('caption', caption);
        if (platform === 'telegram') form.set('parse_mode', 'HTML');
        response = await fetch(apiBase + '/bot' + token + '/sendPhoto', { method: 'POST', body: form, signal: AbortSignal.timeout(coverOrientation === 'portrait' ? 90000 : 60000) });
        methodName = 'sendPhoto';
      }
    } else {
      publishStage = 'send-text-to-platform';
      await markAuditStage(publishStage, 'method=sendMessage');
      response = await fetch(apiBase + '/bot' + token + '/sendMessage', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: String(credential.chat_id), text: caption, ...(platform === 'telegram' ? { parse_mode: 'HTML' } : {}) }),
        signal: AbortSignal.timeout(30000),
      });
      methodName = 'sendMessage';
    }
    const result = await response.json().catch(() => ({})) as any;
    if (!result?.ok) {
      const error = ('HTTP ' + response.status + ': ' + String(result?.description || 'ارسال به کانال ناموفق بود')).slice(0, 300);
      await markAudit(false, 'error=' + error + '; image_bytes=' + coverByteLength + '; image_resolution=' + coverResolution + '; source=' + coverSource);
      return fail(error, 502);
    }
    const messageIds = Array.isArray(result.result)
      ? result.result.map((item: any) => item.message_id).filter(Number.isSafeInteger)
      : [result.result?.message_id].filter(Number.isSafeInteger);
    await markAudit(true, 'method=' + methodName + '; image=' + hasImage + '; coverSource=' + (hasImage ? 'programme:' + coverSource : 'text-only') + '; video=' + Boolean(videoId) + '; messageIds=' + messageIds.join(','));
    return NextResponse.json({ ok: true, method: methodName, messageIds, destination, platform }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    const rawMessage = error instanceof Error ? error.message : String(error || 'unknown');
    const errorDetail = rawMessage
      .replace(/https?:\/\/\S+/gi, '[url]')
      .replace(/bot\d+:[A-Za-z0-9_-]+/g, '[bot-token]')
      .replace(/(token|secret|password|authorization|signature)=?[^\s;&]*/gi, '$1=[redacted]')
      .replace(/[\r\n;]+/g, ' ')
      .slice(0, 220) || errorName;
    console.error('[central-social-publish] failed', { stage: publishStage, errorName, errorDetail });
    await markAudit(false, 'stage=' + publishStage + '; error=' + errorName + '; detail=' + errorDetail, errorName === 'AbortError');
    const stageLabels: Record<string, string> = {
      'verify-bot-token': 'بررسی توکن ربات',
      'verify-channel': 'بررسی کانال مقصد',
      'verify-channel-permissions': 'بررسی مجوز انتشار ربات',
      'create-official-cover': 'دریافت عکس برنامه و ساخت کاور رسمی',
      'load-branded-video': 'دریافت ویدئوی آماده انتشار',
      'send-photo-to-platform': 'ارسال تصویر و کاور به سرویس انتشار',
      'send-video-and-cover-to-platform': 'ارسال ویدئو و کاور به سرویس انتشار',
      'send-text-to-platform': 'ارسال متن به سرویس انتشار',
    };
    const stageLabel = publishStage.startsWith('create-official-cover:')
      ? 'ساخت کاور رسمی — ' + publishStage.slice('create-official-cover:'.length)
      : publishStage.startsWith('create-official-cover-retry:')
        ? 'ساخت مجدد کاور رسمی — ' + publishStage.slice('create-official-cover-retry:'.length)
        : stageLabels[publishStage] || 'ارتباط با سرویس انتشار';
    return fail('انتشار در مرحلهٔ «' + stageLabel + '» ناموفق بود. جزئیات فنی در گزارش فعالیت ثبت شد.', 502);
  }
}
