import assert from 'node:assert/strict';
import { extractPublisherArticleText } from '../src/lib/publisher-content-extractor.ts';
const fixture=['<!doctype html><html><body>','<header class="site-header"><nav>Home News Search Subscribe</nav></header>','<div class="ad-slot">Advertisement — Buy now</div>','<main><article>','<header><h1>The Ellen DeGeneres Show set design revealed</h1><p>Published by the newsroom</p></header>','<div class="entry-content"><p>The Ellen DeGeneres Show studio set was redesigned with a wider stage and a large video wall.</p><p>The production designer added warm wood surfaces and audience seating around the stage.</p></div>','<aside class="related-articles">Related: Other television programmes</aside>','<div class="newsletter-signup">Subscribe to our newsletter</div>','</article></main>','<footer class="site-footer">Contact Privacy Policy All rights reserved</footer>','<script>window.advertisement = "sponsored";</script>','</body></html>'].join('');
const text=extractPublisherArticleText(fixture);
assert.match(text,/The Ellen DeGeneres Show set design revealed/);
assert.match(text,/wider stage and a large video wall/);
assert.match(text,/warm wood surfaces and audience seating/);
for(const item of ['Home News Search Subscribe','Advertisement — Buy now','Related: Other television programmes','Subscribe to our newsletter','Contact Privacy Policy','window.advertisement'])assert.ok(!text.includes(item),'page chrome must not enter article evidence: '+item);
console.log('PASS publisher article extraction: article retained; navigation, ads, related content, newsletter and footer excluded.');
