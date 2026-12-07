import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const route = await readFile(new URL('../src/app/api/publish-social/route.ts', import.meta.url), 'utf8');
assert(route.includes("platform === 'bale' ? 4096 : (hasMedia ? 1024 : 4096)"), 'Bale must accept a 4096-character caption in one media post');
assert(route.includes('const media = [') && route.includes("{ type: 'video', media: videoMediaRef }") && route.includes("{ type: 'photo', media: photoMediaRef"), 'video must be first and the branded photo second in one ordered album');
assert((route.match(/sendMediaGroup/g) || []).length >= 2, 'the media group must be sent as one API request for either URL or uploaded media');
assert(route.includes("method: 'sendMediaGroup'"), 'combined video+image publishing must use one media-group request');
assert(!route.includes('slice(0, 1024)') && !route.includes('slice(0, 4096)'), 'the route must never truncate the complete caption');
console.log('PASS one-post Bale caption limit and video-first/photo-second media group.');
