import assert from 'node:assert/strict';
import { searchNewscastStudioDecorImages } from '../src/lib/newscaststudio-decor-search.ts';

const programme = 'The Ellen DeGeneres Show';
const galleryUrl = 'https://www.newscaststudio.com/setstudio/the-ellen-degeneres-show/';
const galleryImages = Array.from({ length: 9 }, (_, index) => {
  const n = String(index + 1).padStart(2, '0');
  return '<a href="/wp-content/uploads/2014/09/ncs_ellen_' + n + '.jpg"><img src="/wp-content/uploads/2014/09/ncs_ellen_' + n + '-300x200.jpg" alt="Ellen studio set view ' + n + '"></a>';
}).join('');
const searchHtml = '<html><body><header class="site-header">Home Search Subscribe</header>' +
  '<article><a href="' + galleryUrl + '"><h2>The Ellen DeGeneres Show Broadcast Set Design Gallery</h2></a></article>' +
  '<article><a href="https://www.newscaststudio.com/setstudio/the-jennifer-hudson-show/"><h2>The Jennifer Hudson Show Set Design Gallery</h2></a></article>' +
  '<footer>Privacy Policy</footer></body></html>';
const galleryHtml = '<html><head><meta property="og:title" content="The Ellen DeGeneres Show Broadcast Set Design Gallery">' +
  '<meta property="og:description" content="Set design gallery for The Ellen DeGeneres Show"></head><body>' +
  '<nav>Home Search News</nav><div class="ad-slot">Advertisement</div><main><article><h1>The Ellen DeGeneres Show</h1>' +
  '<p>Set Design Consortium Studios / Anton Goss. Fabrication Goodnight &amp; Co. Display Technology Unilumin.</p>' +
  galleryImages + '</article></main><div class="newsletter-signup">Subscribe</div><footer>Privacy Cookie Policy</footer></body></html>';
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
assert.ok(results.some(item => item.url.endsWith('ncs_ellen_01.jpg')), 'the full-resolution gallery image link is preferred over its thumbnail');
assert.ok(!results.some(item => item.url.includes('jennifer-hudson')), 'a different programme gallery is never mixed into the requested programme results');
assert.ok(!results.some(item => /Advertisement|Privacy|Subscribe/.test(item.description)), 'page chrome is not used as image evidence');
assert.ok(requested.every(item => !Object.keys(item.headers).some(key => /authorization|api[-_]?key/i.test(key))), 'the NewscastStudio lane does not send any paid search API credential');
console.log('PASS NewscastStudio direct image search: exact title, gallery photographs, source attribution, no paid token, and cross-programme rejection.');
