import assert from 'node:assert/strict';
import { searchNewscastStudioDecorImages } from '../src/lib/newscaststudio-decor-search.ts';
import { searchStaleNewscastStudioGalleryImages } from '../src/lib/research-provider-orchestrator.ts';

const programme = 'The Ellen DeGeneres Show';
const galleryUrl = 'https://www.newscaststudio.com/setstudio/the-ellen-degeneres-show/';
const galleryImages = Array.from({ length: 9 }, (_, index) => {
  const n = String(index + 1).padStart(2, '0');
  return '<img src="/wp-content/gallery/ellen-season-12/thumbs/thumbs_ncs_ellen_' + n + '.JPG" alt="Ellen studio set view ' + n + '">';
}).join('');
const searchHtml = '<html><body><header class="site-header">Home Search Subscribe</header>' +
  '<main id="main"><div class="box"><div class="news-post"><a href="' + galleryUrl + '">' +
  '<strong class="title"></strong><img src="https://www.newscaststudio.com/wp-content/uploads/2014/09/ncs_ellen_02-360x140.jpg" ' +
  'data-src="https://www.newscaststudio.com/wp-content/uploads/2014/09/ncs_ellen_02-360x140.jpg" alt="">' +
  '<div class="descript"><p>The Ellen DeGeneres Show</p></div></a></div></div>' +
  '<div class="box"><a href="https://www.newscaststudio.com/setstudio/the-jennifer-hudson-show/">' +
  '<img src="/wp-content/uploads/jennifer-hudson-set.jpg"><div class="descript"><p>The Jennifer Hudson Show Set Design Gallery</p></div></a></div></main></body></html>';
const galleryHtml = '<html><head><meta property="og:title" content="The Ellen DeGeneres Show Broadcast Set Design Gallery">' +
  '<meta property="og:description" content="Set design gallery for The Ellen DeGeneres Show"></head><body>' +
  '<nav>Home Search News</nav><div class="ad-slot">Advertisement</div><main><article><h1>The Ellen DeGeneres Show</h1>' +
  '<p>Set Design Consortium Studios / Anton Goss. Fabrication Goodnight &amp; Co. Display Technology Unilumin.</p>' +
  galleryImages +
  '<img src="/wp-content/gallery/ellen-season-12/ncs_ellen_01.JPG" alt="Ellen studio set full view"></article></main>' +
  '<div class="newsletter-signup">Subscribe</div><footer>Privacy Cookie Policy</footer></body></html>';
const requested = [];
const fakeFetch = async (url, init = {}) => {
  requested.push({ url: String(url), headers: init.headers || {} });
  if (String(url).includes('?s=')) return new Response(searchHtml, { status: 200, headers: { 'content-type': 'text/html' } });
  if (String(url) === galleryUrl) return new Response(galleryHtml, { status: 200, headers: { 'content-type': 'text/html' } });
  return new Response('', { status: 404 });
};
const results = await searchNewscastStudioDecorImages([programme], fakeFetch);
assert.ok(requested.some(item => item.url === 'https://www.newscaststudio.com/?s=The%20Ellen%20DeGeneres%20Show'), 'the exact programme name is searched directly on NewscastStudio');
assert.equal(results.length, 8, 'the gallery images are extracted up to the configured eight-image cap');
assert.ok(results.every(item => item.sourceUrl === galleryUrl && item.provider === 'newscaststudio-direct'), 'every image retains its NewscastStudio article attribution and direct provider identity');
assert.ok(results.every(item => item.licenseStatus === 'unknown'), 'NewscastStudio images remain rights-unverified and are not treated as reusable');
assert.ok(results.some(item => item.url.endsWith('/ncs_ellen_01.JPG')), 'the full-resolution gallery image is preferred over its thumbnail');
assert.ok(results.every(item => !item.url.includes('/thumbs/')), 'NextGEN thumbnail URLs are resolved to their original gallery image paths');
assert.ok(!results.some(item => item.url.includes('jennifer-hudson')), 'a different programme gallery is never mixed into the requested programme results');
assert.ok(!results.some(item => /Advertisement|Privacy|Subscribe/.test(item.description)), 'page chrome is not used as image evidence');
assert.ok(requested.every(item => !Object.keys(item.headers).some(key => /authorization|api[-_]?key/i.test(key))), 'the NewscastStudio lane does not send any paid search API credential');

// NewscastStudio sometimes serves an anti-bot interstitial on the gallery page.
// Its own exact-title search result and preview image must still survive.
const blockedFetch = async (url, init = {}) => {
  requested.push({ url: String(url), headers: init.headers || {} });
  if (String(url).includes('?s=')) return new Response(searchHtml, { status: 200, headers: { 'content-type': 'text/html' } });
  if (String(url) === galleryUrl) return new Response('Access challenge', { status: 403 });
  return new Response('', { status: 404 });
};
const fallbackResults = await searchNewscastStudioDecorImages([programme], blockedFetch);
assert.equal(fallbackResults.length, 1, 'an exact-title gallery card image remains available when the gallery detail page blocks server-side fetch');
assert.ok(fallbackResults[0].url.includes('ncs_ellen_02-360x140.jpg'), 'the blocked-page fallback uses the image attached to the matching NewscastStudio gallery search result');
assert.equal(fallbackResults[0].sourceUrl, galleryUrl, 'the fallback image keeps the exact gallery page as its source');


const staleGalleryImages = [
  {
    title: 'The Ellen DeGeneres Show Broadcast Set Design Gallery',
    url: 'https://www.newscaststudio.com/wp-content/gallery/ellen-season-12/ncs_ellen_01.JPG',
    sourceUrl: galleryUrl,
    description: 'Full-resolution studio set photograph',
    provider: 'newscaststudio-direct',
  },
  ...Array.from({ length: 9 }, (_, index) => {
    const n = String(index + 1).padStart(2, '0');
    return {
      title: 'The Ellen DeGeneres Show Broadcast Set Design Gallery',
      url: 'https://www.newscaststudio.com/wp-content/gallery/ellen-season-12/thumbs/thumbs_ncs_ellen_' + n + '.JPG',
      sourceUrl: galleryUrl,
      description: 'Studio set view ' + n,
      provider: 'newscaststudio-direct',
    };
  }),
  {
    title: 'Family Game Fight Broadcast Set Design Gallery',
    url: 'https://www.newscaststudio.com/wp-content/gallery/family-game-fight/family-game-fight-set.jpg',
    sourceUrl: 'https://www.newscaststudio.com/setstudio/family-game-fight/',
    description: 'A different programme gallery',
    provider: 'newscaststudio-direct',
  },
];
const staleCacheRow = {
  response_json: JSON.stringify({ items: staleGalleryImages, provider: 'newscaststudio-direct' }),
  created_at: Math.floor(Date.now() / 1000) - 3600,
};
const staleDb = {
  prepare(sql) {
    assert.ok(sql.includes('SELECT response_json, created_at FROM research_provider_cache WHERE cache_key = ?'), 'stale lookup uses the programme-specific direct publisher cache key');
    return {
      bind(cacheKey) {
        assert.ok(typeof cacheKey === 'string' && cacheKey.length > 0, 'cache lookup is keyed by normalized programme identity');
        return { first: async () => staleCacheRow };
      },
    };
  },
};
const staleImages = await searchStaleNewscastStudioGalleryImages(staleDb, [programme]);
assert.equal(staleImages.length, 8, 'stale cache returns no more than eight exact NewscastStudio gallery images');
assert.ok(staleImages.every(item => item.staleCache && item.provider === 'newscaststudio-direct-stale-cache'), 'cached images are explicitly stale and never labeled as fresh direct results');
assert.ok(staleImages.every(item => item.sourceUrl === galleryUrl && item.url.includes('/wp-content/gallery/')), 'cached images retain the original publisher gallery and exact source image URLs');
assert.ok(staleImages[0].url.endsWith('/ncs_ellen_01.JPG') && !staleImages[0].url.includes('/thumbs/'), 'full-resolution cached gallery images are preferred before thumbnails.');
assert.ok(staleImages.every(item => !item.url.includes('family-game-fight')), 'a different programme gallery is rejected even when present in the same cache payload');
assert.deepEqual(await searchStaleNewscastStudioGalleryImages(staleDb, ['The Jennifer Hudson Show']), [], 'cached images for a different programme are never reused');
assert.deepEqual(await searchStaleNewscastStudioGalleryImages(staleDb, ['']), [], 'empty programme identity never returns cached images');

console.log('PASS NewscastStudio direct image search: exact title, full-resolution NextGEN images, blocked-page fallback, attribution, no paid token, and cross-programme rejection.');
