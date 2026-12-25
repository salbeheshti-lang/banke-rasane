import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const activity = read('src/app/api/central/v1/activity/route.ts');
const shows = read('src/app/api/central/v1/shows/route.ts');
const mediaAudit = read('src/app/api/central/v1/media/audit/route.ts');
const analytics = read('src/app/api/central/v1/analytics/report/route.ts');
const challenge = read('src/app/api/central/v1/auth/challenge/route.ts');
const login = read('src/app/api/central/v1/auth/login/route.ts');
const me = read('src/app/api/central/v1/auth/me/route.ts');
const favorites = read('src/app/api/central/v1/favorites/route.ts');
const page = read('src/app/page.tsx');
const api = read('src/lib/api.ts');

assert.match(activity, /pageSize \+ 1/);
assert.match(activity, /hasMore/);
assert.match(activity, /SELECT u\.id AS userId, u\.username, u\.name AS userName FROM users u WHERE EXISTS/);
assert.match(activity, /LIMIT 1000/);
assert.doesNotMatch(activity, /SELECT COUNT\(\*\) AS total FROM activity_log/i);
assert.doesNotMatch(activity, /SELECT DISTINCT a\.user_id AS userId/);

assert.match(shows, /LIMIT \? OFFSET \?/);
assert.match(shows, /limit \+ 1/);
assert.match(shows, /pagination: \{ page, limit, hasMore \}/);
assert.doesNotMatch(shows, /SELECT COUNT\(\*\) AS total FROM shows/i);

assert.match(mediaAudit, /limit \+ 1/);
assert.match(mediaAudit, /hasMore/);
assert.doesNotMatch(mediaAudit, /COUNT\(\*\).*media_objects/i);

assert.match(analytics, /activity_daily_rollups/);
assert.doesNotMatch(analytics, /FROM activity_log/i);

assert.match(challenge, /CENTRAL_AUTH_UNAVAILABLE/);
assert.match(login, /CENTRAL_AUTH_UNAVAILABLE/);
assert.match(me, /CENTRAL_SESSION_UNAVAILABLE/);
assert.match(favorites, /CENTRAL_FAVORITES_UNAVAILABLE/);

assert.match(page, /setHasMore/);
assert.match(api, /hasMore: boolean/);
assert.match(api, /while \(hasMore\)/);
console.log('PASS: D1 list, activity, media-audit and analytics reads are bounded or rollup-backed; transient auth failures remain retryable.');
