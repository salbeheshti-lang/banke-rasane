/* eslint @typescript-eslint/no-require-imports: off */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const EXPECTED = 'مانیتورینگ مرکز طرح و برنامه سیما';
const FORBIDDEN = [/تهیه[\\u200c ]شده برای/u, /Made\\s+for/i];
const ASSETS = ['client-logo.png', 'client-logo-white.png', 'banke-rasane-logo.png'];
const FEATURE_MARKERS = [
  'ظرفیت بهره‌برداری',
  'decorIncluded',
  'ویدئو', // visible video-editor UI marker; MP4 validation is covered by API tests

  'ویکی‌پدیا',
  'IMDb',
  'mobile-bottom-nav',
  'top-hamburger',
  'header-organization-brand',
  'app-brand-footer',
  'auto-fetch-button',
  'client-logo-white.png',
  'saved-program-video',
  '/api/settings/logo',
];

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function assertBranding(chunks, label) {
  const source = chunks.join('\\n');
  assert(source.includes(EXPECTED), label + ': compiled app must contain the exact organization identity');
  for (const pattern of FORBIDDEN) {
    assert(!pattern.test(source), label + ': forbidden commissioning label found: ' + pattern);
  }
}

function assertFeatures(chunks, label) {
  const source = chunks.join('\\n');
  for (const marker of FEATURE_MARKERS) {
    assert(source.includes(marker), label + ': required UI feature missing from compiled bundle: ' + marker);
  }
}

async function localCheck() {
  const pageSource = fs.readFileSync(path.join(process.cwd(), 'src', 'app', 'page.tsx'), 'utf8');
  const resolverStart = pageSource.indexOf('function getShowThumbnail(');
  const resolverEnd = pageSource.indexOf('function generateThumbnailColors', resolverStart);
  assert(resolverStart >= 0 && resolverEnd > resolverStart, 'Programme thumbnail resolver must exist');
  const resolver = pageSource.slice(resolverStart, resolverEnd);
  assert(resolver.includes('[...cardImages].reverse().find(isRenderableImage)'), 'Programme cards must select the newest dedicated programme-gallery image');
  assert(resolver.includes('const galleryImages = Array.isArray(show.images) ? show.images : []') && resolver.includes('[...galleryImages].reverse().find'), 'Decor gallery images must remain available as a fallback');
  assert(resolver.indexOf('const latestProgramImage') < resolver.indexOf('const latestGalleryImage'), 'Dedicated programme artwork must take priority over decor gallery images');
  assert(!resolver.includes('show.decorIncluded !== false'), 'Gallery image selection must not depend on decorIncluded');
  assert(resolver.includes("/^\\/program-images\\/[a-zA-Z0-9._/-]+\\.(?:png|jpe?g|webp|gif)$/i.test(value)"), 'Gallery and programme artwork must accept uploaded /program-images paths');

  // PDF reports use a fixed branded template, never programme photos.
  const pdfSource = fs.readFileSync(path.join(process.cwd(), 'src', 'app', 'api', 'export-pdf-file', 'route.ts'), 'utf8');
  assert(pdfSource.includes("pageSize: 'A4'") && pdfSource.includes("pageOrientation: 'portrait'"), 'PDF export must use A4 portrait pages');
  const fetchInfoSource = fs.readFileSync(path.join(process.cwd(), 'src', 'app', 'api', 'fetch-show-info', 'route.ts'), 'utf8');
  assert(fetchInfoSource.includes('fetchImdbSuggestionPoster'), 'IMDb import must try the exact-ID public suggestion poster fallback');
  assert(fetchInfoSource.includes('P3383') && fetchInfoSource.includes('P18'), 'IMDb import must prefer exact Wikidata title posters before general images');
  assert(fetchInfoSource.includes('OFFICIAL_PROGRAM_IMAGE_FALLBACKS_BY_TITLE') && fetchInfoSource.includes('ayuready'), 'Ayuready artwork fallback must be keyed by programme title, not the mismatched IMDb ID');
  assert(fetchInfoSource.includes('titleMismatch') && fetchInfoSource.includes('detectedTitle'), 'Mismatched IMDb IDs must be detected and their metadata rejected');
  assert(fetchInfoSource.includes('if (!titleMismatch && !info.programImage && imdbMatch)'), 'Exact IMDb poster fallback must run only when the IMDb title matches, including decor mode');
  assert(fetchInfoSource.includes("['en', 'fa', 'ja']") && fetchInfoSource.includes("pageTitle.replace(/\\s+/g, '')"), 'Programme image fallback must include Japanese Wikipedia titles with whitespace-insensitive matching');
  const edgeImageSource = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'edge-image-fetch.ts'), 'utf8');
  assert(edgeImageSource.includes('P3383') && edgeImageSource.includes('pageimages'), 'Manual IMDb/Wikipedia image links must use exact poster and pageimages fallbacks');
  assert(fetchInfoSource.includes("item?.id || '').toLowerCase() === imdbId.toLowerCase()"), 'IMDb suggestion results must match the exact supplied title ID');
  assert(pdfSource.includes('appLogoDataUrl') && pdfSource.includes('organizationLogoDataUrl') && !pdfSource.includes('show.programLogo'), 'PDF template must use only the fixed BankResaneh app logo and organization logo');
  assert(pdfSource.includes('getCloudflareContext') && pdfSource.includes('ASSETS'), 'PDF logos must load from the Cloudflare Static Assets binding');
  assert(!pdfSource.includes('show.images') && !pdfSource.includes('show.programImages') && !pdfSource.includes('show.imageSource'), 'PDF export must never embed programme gallery photos or card artwork');

  assert(pageSource.includes('const directProgramImageUrl') && pageSource.includes('organizationLogoPreviewUrl'), 'Social post preview must compose the programme artwork and organization logo');
  assert(pageSource.includes('info.titleMismatch') && pageSource.includes('لینک IMDb مربوط به'), 'The import form must warn when an IMDb link points to a different title');
  for (const marker of ['social-post-preview-video', 'social-post-preview-cover', 'social-post-preview-cover-pending']) assert(pageSource.includes(marker), 'Social post preview source is missing marker: ' + marker);
  assert(pageSource.includes('composeSocialCover16x9') && /composeSocialCover16x9\(\{[\s\S]*?programLogo/.test(pageSource) && /composeSocialCover16x9\(\{[\s\S]*?organizationLogo/.test(pageSource), 'The composed 16:9 social cover must carry both the programme logo and the organization logo on the cinematic banner');
  const listStart = pageSource.indexOf('function ProgramListRow(');
  const listEnd = pageSource.indexOf('function ShowDetailsModal(', listStart);
  assert(listStart >= 0 && listEnd > listStart, 'Genre list-card component must exist');
  const listCard = pageSource.slice(listStart, listEnd);
  assert(listCard.includes('thumb.image && (') && listCard.includes('src={thumb.image}'), 'Genre list cards must render the resolved programme image');
  const assetRoot = path.join(process.cwd(), '.open-next', 'assets');
  for (const name of ASSETS) {
    const file = path.join(assetRoot, name);
    assert(fs.existsSync(file), 'Missing deployed public asset: ' + name);
    assert(fs.statSync(file).size > 1000, 'Public asset is unexpectedly small: ' + name);
  }
  const jsFiles = walk(path.join(assetRoot, '_next', 'static', 'chunks')).filter(file => file.endsWith('.js'));
  assert(jsFiles.length > 0, 'No compiled Next.js JavaScript chunks found');
  const compiledChunks = jsFiles.map(file => fs.readFileSync(file, 'utf8'));
  assertBranding(compiledChunks, 'Local Cloudflare build');
  assertFeatures(compiledChunks, 'Local Cloudflare build');
  const cssFiles = walk(path.join(assetRoot, '_next', 'static', 'css')).filter(file => file.endsWith('.css'));
  assert(cssFiles.length > 0, 'No compiled CSS assets found');
  const compiledCss = cssFiles.map(file => fs.readFileSync(file, 'utf8')).join('\\n');
  assert(compiledCss.includes('-webkit-touch-callout'), 'Mobile long-press callout must remain enabled for text fields');
  assert(compiledCss.includes('user-select:text') || compiledCss.includes('user-select: text'), 'Mobile text fields must remain selectable');
  console.log('PASS local build contains exact branding, required capacity/decor/video/import UI, mobile navigation, touch text selection, and all three logo assets.');
}

function cacheBusted(url, attempt) {
  const result = new URL(url);
  result.searchParams.set('__bankresaneh_deploy_check', Date.now() + '-' + attempt);
  return result.toString();
}

async function requestFresh(url, attempt) {
  return fetch(cacheBusted(url, attempt), {
    cache: 'no-store',
    headers: { 'cache-control': 'no-cache, no-store, max-age=0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
}

async function remoteCheck(base) {
  const deadline = Date.now() + 90_000;
  let attempt = 0;
  let lastFailure = 'No deployment response received';

  // Cloudflare can propagate a Worker version and its content-addressed assets
  // to different edge locations at slightly different times. Re-read the HTML
  // on every attempt; never retry an old chunk URL from a stale HTML response.
  while (Date.now() < deadline) {
    attempt += 1;
    try {
      const rootResponse = await requestFresh(base + '/', attempt);
      if (rootResponse.status !== 200) {
        lastFailure = 'Preview root returned HTTP ' + rootResponse.status;
      } else {
        const html = await rootResponse.text();
        const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(match => match[1]);
        assert(scripts.length > 0, 'Preview HTML must reference compiled JavaScript chunks');

        const chunkResults = await Promise.all(scripts.map(async src => {
          const url = new URL(src, base).toString();
          const response = await requestFresh(url, attempt);
          return { url, status: response.status, body: response.ok ? await response.text() : '' };
        }));
        const failedChunk = chunkResults.find(item => item.status !== 200);
        if (failedChunk) {
          lastFailure = 'Chunk still unavailable at edge (HTTP ' + failedChunk.status + '): ' + failedChunk.url;
        } else {
          const logoResults = await Promise.all(ASSETS.map(async name => {
            const response = await requestFresh(new URL('/' + name, base).toString(), attempt);
            const bytes = response.ok ? new Uint8Array(await response.arrayBuffer()) : new Uint8Array();
            return { name, status: response.status, size: bytes.length };
          }));
          const failedLogo = logoResults.find(item => item.status !== 200 || item.size <= 1000);
          if (failedLogo) {
            lastFailure = 'Logo unavailable or incomplete: ' + failedLogo.name + ' (HTTP ' + failedLogo.status + ', ' + failedLogo.size + ' bytes)';
          } else {
            const chunks = chunkResults.map(item => item.body);
            assertBranding(chunks, 'Deployed preview');
            assertFeatures(chunks, 'Deployed preview');
            console.log('PASS deployed preview serves current compiled JS, exact organization identity, required features, and all logo assets after ' + attempt + ' edge check(s).');
            return;
          }
        }
      }
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      lastFailure = error.message || String(error);
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(3000, Math.max(500, deadline - Date.now()))));
  }

  throw new Error('Cloudflare deployment did not converge to a consistent HTML/asset version within 90 seconds. Last check: ' + lastFailure);
}

(async () => {
  const urlIndex = process.argv.indexOf('--url');
  if (urlIndex >= 0) await remoteCheck(process.argv[urlIndex + 1]);
  else await localCheck();
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
