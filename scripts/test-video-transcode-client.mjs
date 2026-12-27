import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

const source = await readFile(new URL('../src/lib/video-transcode-client.ts', import.meta.url), 'utf8');
const pageSource = await readFile(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
assert.ok(pageSource.includes('const MAX_CLIP_SECONDS = 60;'), 'video editor UI must use a single 60-second limit');
assert.ok(!pageSource.includes('start + 30') && !pageSource.includes('clipLength > 30') && !pageSource.includes('end - start > 30') && !pageSource.includes('Math.min(30, d)'), 'video editor UI must not retain a hidden 30-second cap');
assert.ok(pageSource.includes('۰۱:۰۰'), 'video editor UI must display the 60-second maximum');
assert.ok(pageSource.includes("Q67765302: 'Peacock'"), 'Peacock Wikidata ID must display as its human-readable network name');
assert.ok(pageSource.includes('function normalizeBroadcastNetwork'), 'broadcast network identifiers must be normalized before display');
assert.ok(pageSource.includes('researchFacts.wikidataNetwork') && pageSource.includes('const importedNetwork = normalizeBroadcastNetwork(info.source || researchFacts.tvmazeNetwork || researchFacts.wikidataNetwork)'), 'broadcast network import must fall back to verified Wikidata labels when TVmaze has no network');
assert.ok(pageSource.includes('updated.source = normalizeBroadcastNetwork(updated.source)'), 'legacy network IDs must be normalized before they are saved from the import form');

const filter = source.match(/const filter = '([^']+)';/)?.[1] || '';
assert.ok(filter, 'browser video filter must be present');
assert.ok(filter.includes('scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720'), 'video output must keep its own 16:9 frame');
assert.ok(!/scale=w=main_w/.test(filter), 'main_w is not a valid scale-filter variable');
assert.ok(filter.includes('overlay=x=0:y=0:format=auto[v]'), 'transparent full-frame logo canvas must be composited without shifting its bottom-centred marks');
assert.ok(source.includes('duration > 60') && source.includes('حداکثر ۶۰ ثانیه'), 'branded clips must allow up to 60 seconds');
assert.ok(source.includes("'-preset', 'superfast'"), 'browser video encoding must use the faster superfast preset without changing output duration or bitrate');
assert.ok(pageSource.includes('onUserUpdated={setCurrentUser}'), 'profile modal changes must update the authenticated app state without a reload');
assert.ok(pageSource.includes('onProfileUpdated={setCurrentUser}'), 'settings profile changes must update the authenticated app state without a reload');
assert.ok(pageSource.includes('onUserUpdated(savedProfile)'), 'profile modal must apply saved profile data to the live app state');
const profileModalStart = pageSource.indexOf('function UserProfileModal(');
const profileModalEnd = pageSource.indexOf('\nfunction ContactRow(', profileModalStart);
const profileModalSource = pageSource.slice(profileModalStart, profileModalEnd);
const profileTabStart = pageSource.indexOf('function ProfileTab(');
const profileTabEnd = pageSource.indexOf('\nfunction ', profileTabStart + 1);
const profileTabSource = pageSource.slice(profileTabStart, profileTabEnd);
assert.ok(profileModalStart >= 0 && profileModalEnd > profileModalStart && !profileModalSource.includes('window.location.reload();'), 'saving the user profile modal must not reload the whole application');
assert.ok(profileTabStart >= 0 && profileTabEnd > profileTabStart && profileTabSource.includes('onUserUpdated?.(savedProfile)') && !profileTabSource.includes('window.location.reload();'), 'saving the settings profile must update the app in place without reloading');
assert.ok(pageSource.includes('const normalize = (show: TalkShow): TalkShow => ({') && pageSource.includes('source: normalizeBroadcastNetwork(show.source),'), 'legacy local show overrides must not restore raw broadcast network IDs');
assert.ok(!filter.includes('shortest=1') && !source.includes("'-shortest'"), 'output duration must be controlled by the explicit -t value, not truncated by overlay/audio shortest-stream flags');
assert.ok(source.includes("'-map', '0:a?'"), 'source audio must be retained when present');
assert.ok(source.includes("'-metadata', 'comment=bankresaneh-social-v1'"), 'branded MP4 marker must remain present');
assert.ok(source.includes("'/api/ffmpeg'"), 'Cloudflare must load FFmpeg core from the same-origin proxy before public CDNs');

// Video branding is intentionally independent from the still-cover renderer.
assert.ok(!source.includes("from '@/lib/social-cover'"), 'video must not import or reuse the still-cover design');
assert.ok(source.includes('async function createLogoStrip()'), 'video must build its own transparent logo canvas');
assert.ok(source.includes('const width = 1280') && source.includes('const height = 720'), 'video logo canvas must match the video frame');
assert.ok(source.includes('function getVisibleLogoBounds(logo: HTMLImageElement)'), 'video must inspect the visible alpha bounds of each source logo');
assert.ok(source.includes('const appWidth = appBounds.width * appScale') && source.includes('const orgWidth = orgBounds.width * orgScale'), 'video must size each logo from its trimmed visible artwork');
assert.ok(source.includes('left + appWidth') && source.includes('const opticalOverlap = 0') && source.includes('const left = (width - appWidth - orgWidth + opticalOverlap) / 2'), 'visible logo artwork must be centred with the explicit optical overlap applied to the cropped marks');
assert.ok(source.includes('const bottom = 18'), 'the logo pair must sit at the bottom of the video frame');
assert.ok(source.includes("image.src = '/client-logo-white.png'"), 'video must use the official organization logo asset');
assert.ok(source.includes("image.src = '/banke-rasane-logo.png'"), 'video must use the official Banke Rasane logo asset');
assert.ok(!source.includes('composeSocialBrandLockup'), 'video must not reuse the still-cover lockup renderer');

const proxy = await readFile(new URL('../src/app/api/ffmpeg/[asset]/route.ts', import.meta.url), 'utf8');
assert.ok(proxy.includes("'ffmpeg-core.js'") && proxy.includes("'ffmpeg-core.wasm'") && proxy.includes('FFMPEG_CORE_UNAVAILABLE'), 'same-origin FFmpeg proxy must allow only the pinned core assets and report safe failures');
await access(new URL('../public/banke-rasane-logo.png', import.meta.url));
await access(new URL('../public/client-logo-white.png', import.meta.url));

process.stdout.write('PASS: video uses its own transparent full-frame canvas with two official logos side by side at bottom centre; still-cover renderer remains separate.\\n');
