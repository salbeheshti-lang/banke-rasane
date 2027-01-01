import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { searchNewscastStudioDecorText } from '../src/lib/newscaststudio-decor-text-search.ts';
import { searchNewscastStudioDecorImages } from '../src/lib/newscaststudio-decor-search.ts';

const fetchShowInfoSource = readFileSync(new URL('../src/app/api/central/v1/fetch-show-info/route.ts', import.meta.url), 'utf8');
const pageSource = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
const previewSource = readFileSync(new URL('../src/app/api/central/v1/decor-source-preview/route.ts', import.meta.url), 'utf8');
const newscastTextSource = readFileSync(new URL('../src/lib/newscaststudio-decor-text-search.ts', import.meta.url), 'utf8');
const newscastImageSource = readFileSync(new URL('../src/lib/newscaststudio-decor-search.ts', import.meta.url), 'utf8');
assert.match(fetchShowInfoSource, /requestBody\?\.directPublisherOnly === true/, 'the dedicated NewscastStudio route remains isolated');
assert.match(fetchShowInfoSource, /Provider lanes are strictly independent/, 'provider searches do not invoke NewscastStudio implicitly');
assert.match(fetchShowInfoSource, /isReviewableDecorCandidate/, 'manual review candidates require programme identity and décor context');
assert.match(pageSource, /includeDirectPublisher: false/, 'all three provider UI lanes are independent');
assert.match(pageSource, /flexibleToken/, 'browser translation tolerates whitespace inserted into placeholders');
assert.match(previewSource, /PUBLISHER_HTTP_/, 'blocked publisher responses are exposed as a non-fatal direct-fetch fallback');
assert.match(newscastTextSource, /fetchPublisherPage\(searchUrl,[\s\S]*?fetchImpl, true\)/, 'the direct NewscastStudio text search uses the existing QA Browser Run binding for its search page');
assert.match(newscastTextSource, /pages\.sort\([\s\S]*?setstudio/, 'the exact SetStudio gallery is prioritized for the single bounded Browser Run detail fetch');
assert.match(newscastImageSource, /fetchPublisherPage\(searchUrl,[\s\S]*?fetchImpl, true\)/, 'the direct NewscastStudio image search uses Browser Run rather than ordinary Worker fetch for publisher HTML');
assert.match(newscastImageSource, /inspectNewscastStudioPage\(page\.url, fetchImpl, pageIndex === 0\)/, 'only the highest-priority exact gallery receives the second bounded Browser Run request');
assert.match(previewSource, /previewText: String\(body\?\.snippet \|\| ''\)\.trim\(\)\.slice/, 'a blocked publisher preserves only the search-engine excerpt as a limited preview');
assert.match(previewSource, /previewKind: cached \? 'stale_cached_extraction' : 'search_excerpt'/, 'the fallback preview distinguishes a previous cached extraction from a search-engine excerpt');
assert.match(previewSource, /PUBLISHER_FETCH_FAILED/, 'direct publisher fetch failures return a clearly labeled non-fatal preview');
assert.doesNotMatch(previewSource, /FIRECRAWL_HTTP_402|FIRECRAWL_NOT_CONFIGURED|api\.firecrawl\.dev/, 'opening a source preview never depends on Firecrawl or its quota');
assert.match(pageSource, /decorCandidatePreviewKinds/, 'the UI tracks the provenance of candidate previews');
assert.match(pageSource, /گزیدهٔ موتور جست‌وجو؛ متن کامل دریافت نشده/, 'the UI never labels a search excerpt as translated full text');
assert.match(pageSource, /بازکردن جستجو در NewscastStudio/, 'a blocked publisher fallback is labelled as a search page, not as an article link');

const programme = 'The Ellen DeGeneres Show';
const galleryUrl = 'https://www.newscaststudio.com/setstudio/the-ellen-degeneres-show/';
const searchHtml = `<html><body><main>
  <a href="${galleryUrl}"><div class="descript">Broadcast Set Design Gallery</div></a>
  <a href="https://www.newscaststudio.com/setstudio/the-jennifer-hudson-show/"><div class="descript">The Jennifer Hudson Show Set Design Gallery</div></a>
</main></body></html>`;
const galleryHtml = `<html><head>
  <meta property="og:title" content="The Ellen DeGeneres Show Broadcast Set Design Gallery">
  <meta property="og:description" content="The Ellen DeGeneres Show studio set design by Consortium Studios.">
</head><body><main><article>
  <h1>The Ellen DeGeneres Show Broadcast Set Design Gallery</h1>
  <p>The Ellen DeGeneres Show studio set debuted with the start of season 12 in September 2014.</p>
  <p>The set is located on the Warner Brothers Studios lot in Burbank, California.</p>
  <p>Set Design: Consortium Studios / Anton Goss. Fabrication: Goodnight &amp; Co. Display Technology: Unilumin.</p>
  <p>The studio uses large LED video display panels and a layered stage arrangement.</p>
  <img src="/wp-content/plugins/a3-lazy-load/assets/images/lazy_placeholder.gif" data-src="/wp-content/gallery/ellen-season-12/ncs_ellen_01.JPG" alt="Ellen studio set full view">\n  <img src="/wp-content/plugins/a3-lazy-load/assets/images/lazy_placeholder.gif" alt="placeholder only">
</article></main></body></html>`;
const calls = [];
const fakeFetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers || {} });
  if (String(url).includes('?s=')) return new Response(searchHtml, { status: 200, headers: { 'content-type': 'text/html' } });
  if (String(url) === galleryUrl) return new Response(galleryHtml, { status: 200, headers: { 'content-type': 'text/html' } });
  return new Response('', { status: 404 });
};

const result = await searchNewscastStudioDecorText([programme], fakeFetch);
assert.ok(calls.some(call => call.url === 'https://www.newscaststudio.com/?s=The%20Ellen%20DeGeneres%20Show'), 'search uses the complete programme name directly on NewscastStudio');
assert.equal(result.sources.length, 1, 'the exact programme gallery is accepted when substantive publisher text is available');
assert.equal(result.sources[0].url, galleryUrl, 'accepted evidence retains the publisher URL');
assert.equal(result.sources[0].sourceType, 'newscaststudio-direct', 'the direct source is distinguishable from paid search providers');
assert.match(result.sources[0].excerpt, /Consortium Studios/);
assert.match(result.sources[0].excerpt, /LED video display panels/);
assert.equal(result.reviewCandidates.length, 0, 'unrelated programme galleries are not added to the review list');
assert.equal(result.diagnostics.provider, 'newscaststudio-direct');
assert.equal(result.diagnostics.accepted, 1);
assert.equal(result.images.length, 1, 'the direct text lane reuses the same fetched gallery HTML to extract images without a second Browser Run');
assert.ok(result.images[0].url.endsWith('/ncs_ellen_01.JPG') && result.images[0].sourceUrl === galleryUrl, 'extracted gallery images retain the exact publisher page attribution');
assert.equal(result.images.some(image => /lazy_placeholder|placeholder/i.test(image.url)), false, 'lazy placeholders are never returned as gallery images');
assert.ok(calls.every(call => !Object.keys(call.headers).some(key => /authorization|api[-_]?key/i.test(key))), 'the direct lane never sends paid-provider credentials');

const blockedFetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers || {} });
  if (String(url).includes('?s=')) return new Response(searchHtml, { status: 200, headers: { 'content-type': 'text/html' } });
  if (String(url) === galleryUrl) return new Response('Access challenge', { status: 403 });
  return new Response('', { status: 404 });
};
const blocked = await searchNewscastStudioDecorText([programme], blockedFetch);
assert.equal(blocked.sources.length, 0, 'blocked publisher pages are never promoted to accepted evidence');
assert.equal(blocked.reviewCandidates.length, 1, 'blocked exact-programme result remains available for manual review');
assert.equal(blocked.reviewCandidates[0].status, 'page_unavailable');
assert.equal(blocked.diagnostics.needsReview, 1);

const restFallbackFetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers || {} });
  if (String(url).includes('?s=')) return new Response('Blocked search page', { status: 403 });
  if (String(url).includes('/wp-json/wp/v2/search?')) {
    return new Response(JSON.stringify([{ title: { rendered: 'The Ellen DeGeneres Show Broadcast Set Design Gallery' }, url: galleryUrl, excerpt: { rendered: 'Studio set design gallery' } }]), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }
  if (String(url) === galleryUrl) return new Response(galleryHtml, { status: 200, headers: { 'content-type': 'text/html' } });
  return new Response('', { status: 404 });
};
const restFallback = await searchNewscastStudioDecorText([programme], restFallbackFetch);
assert.equal(restFallback.sources.length, 1, 'the public WordPress search endpoint recovers exact NewscastStudio results when the HTML search page is blocked');
assert.ok(calls.some(call => call.url.includes('/wp-json/wp/v2/search?search=The%20Ellen%20DeGeneres%20Show')), 'the fallback remains a direct no-key NewscastStudio search');
assert.equal(restFallback.diagnostics.searchSucceeded, true);

const rssFallbackFetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers || {} });
  if (String(url).includes('?s=') && !String(url).includes('&feed=rss2')) return new Response('Blocked HTML search', { status: 403 });
  if (String(url).includes('/wp-json/wp/v2/search?')) return new Response('Blocked REST search', { status: 403 });
  if (String(url).includes('&feed=rss2')) {
    return new Response(`<rss><channel><item><title>The Ellen DeGeneres Show Broadcast Set Design Gallery</title><link>${galleryUrl}</link><description>Studio set design gallery</description></item></channel></rss>`, {
      status: 200, headers: { 'content-type': 'application/rss+xml' },
    });
  }
  if (String(url) === galleryUrl) return new Response(galleryHtml, { status: 200, headers: { 'content-type': 'text/html' } });
  return new Response('', { status: 404 });
};
const rssFallback = await searchNewscastStudioDecorText([programme], rssFallbackFetch);
assert.equal(rssFallback.sources.length, 1, 'the direct publisher RSS search recovers an exact programme result when HTML and REST search are blocked');
assert.ok(calls.some(call => call.url.includes('&feed=rss2')), 'RSS fallback still queries only NewscastStudio');

const fullyBlockedFetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers || {} });
  return new Response('Access denied', { status: 403 });
};
const fullyBlocked = await searchNewscastStudioDecorText([programme], fullyBlockedFetch);
assert.equal(fullyBlocked.sources.length, 0, 'fully blocked publisher endpoints never create accepted evidence');
assert.equal(fullyBlocked.reviewCandidates.length, 1, 'fully blocked direct search retains a manual-review link');
assert.equal(fullyBlocked.reviewCandidates[0].url, 'https://www.newscaststudio.com/?s=The%20Ellen%20DeGeneres%20Show');
assert.equal(fullyBlocked.reviewCandidates[0].status, 'page_unavailable');

console.log('PASS NewscastStudio direct décor text: exact-title search, article extraction, RSS fallback, no-paid-token behavior, and manual review when blocked.');


const imageCalls = [];
const imageUrl = 'https://www.newscaststudio.com/wp-content/uploads/2014/09/ellen-studio-set.jpg';
const imageFallbackFetch = async (url, init = {}) => {
  imageCalls.push(String(url));
  if (String(url).includes('?s=') && !String(url).includes('&feed=rss2')) return new Response('Blocked HTML search', { status: 403 });
  if (String(url).includes('/wp-json/wp/v2/search?')) return new Response('Blocked REST search', { status: 403 });
  if (String(url).includes('&feed=rss2')) {
    const rss = '<rss><channel><item><title>The Ellen DeGeneres Show Broadcast Set Design Gallery</title><link>' + galleryUrl + '</link><description><![CDATA[<p>The Ellen DeGeneres Show studio set design gallery.</p><img src="' + imageUrl + '" alt="Ellen studio set">]]></description><media:content url="' + imageUrl + '" medium="image" /></item></channel></rss>';
    return new Response(rss, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
  }
  if (String(url) === galleryUrl) return new Response('Access challenge', { status: 403 });
  return new Response('', { status: 404 });
};
const directImages = await searchNewscastStudioDecorImages([programme], imageFallbackFetch);
assert.ok(imageCalls.some(url => url.includes('&feed=rss2')), 'image search falls back to NewscastStudio RSS after HTML and REST are blocked');
assert.equal(directImages.length, 1, 'an exact-programme NewscastStudio RSS image is retained when the gallery page blocks inspection');
assert.equal(directImages[0].url, imageUrl, 'the image URL comes directly from NewscastStudio RSS content');
assert.equal(directImages[0].sourceUrl, galleryUrl, 'the image retains its NewscastStudio gallery attribution');
assert.equal(directImages[0].provider, 'newscaststudio-direct');
