import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const route = await readFile(new URL('../src/app/api/publish-social/route.ts', import.meta.url), 'utf8');
const page = await readFile(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
assert(route.includes("platform === 'bale' ? 4096 : (hasMedia ? 1024 : 4096)"), 'Bale must accept a 4096-character caption in one media post');
assert(route.includes('const media = [') && route.includes("{ type: 'video', media: videoMediaRef }") && route.includes("{ type: 'photo', media: photoMediaRef"), 'video must be first and the branded photo second in one ordered album');
assert((route.match(/sendMediaGroup/g) || []).length >= 2, 'the media group must be sent as one API request for either URL or uploaded media');
assert(route.includes("method: 'sendMediaGroup'"), 'combined video+image publishing must use one media-group request');
assert(!route.includes('slice(0, 1024)') && !route.includes('slice(0, 4096)'), 'the route must never truncate the complete caption');
assert(page.includes("selectedPlatform === 'بله' ? TELEGRAM_MESSAGE_LIMIT") || page.includes("selectedPlatform === 'بله' ? 4096"), 'Bale UI must use its 4096-character single-post limit');
assert((page.match(/if \(directCaptionTooLong\)/g) || []).length >= 2, 'both direct and manual publishing must reject over-limit captions without splitting');
assert(page.indexOf("files.push(new File([videoBlob]") < page.indexOf("files.push(new File([blob]"), 'manual share sheet must place video before the branded image');
assert(page.includes('اسلاید ۱ — ویدئوی برنامه') && page.includes('اسلاید ۲ — تصویر برنامه با قاب طلایی'), 'preview must show video first and the branded photo second');
assert(page.includes('src={coverPreviewUrl}'), 'preview must display the actual branded cover, not the raw programme photo');
console.log('PASS one-post Bale caption limit and video-first/photo-second media group.');
