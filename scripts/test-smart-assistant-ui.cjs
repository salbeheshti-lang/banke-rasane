/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'page.tsx'), 'utf8');
const assistant = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'smart-assistant', 'route.ts'), 'utf8');
const centralAssistant = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'smart-assistant', 'route.ts'), 'utf8');
const programAnalysis = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'program-analysis', 'route.ts'), 'utf8');
const fetchShowInfo = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'fetch-show-info', 'route.ts'), 'utf8');

assert.match(page, /fetchWithSessionRecovery\(usesCentralApi\(\) \? '\/api\/central\/v1\/smart-assistant' : '\/api\/smart-assistant'/, 'Add/Edit UI must use central D1 Smart Assistant on Cloudflare and preserve the legacy endpoint elsewhere');
assert.match(page, /buildAssistantSourceInfo\(info, fetchUrl\)/, 'metadata research sources must be retained for assistant review');
assert.match(page, /sourcePriority: Record<string, number>/, 'structured programme evidence must be prioritized over search snippets');
assert.match(page, /rankedSources\.slice\(0, 8\)/, 'the assistant must receive enough ranked sources for field-level review');
assert.match(page, /sourceInfoSize\(\) > 10_000/, 'source context must be bounded before posting the AI review request');
assert.match(page, /sourceInfo,\s*sourceUrl/, 'the UI must send source evidence and the selected source URL');
assert.match(page, /applySmartAssistantSuggestions/, 'suggestions must require an explicit user approval action');
assert.match(page, /مشاهده منبع/, 'the preview must expose source links');
assert.match(page, /تأیید و اعمال پیشنهادهای مستند/, 'the preview must offer an explicit apply action');
assert.match(assistant, /payload\.length > 24000/, 'the endpoint must enforce a bounded research payload');
assert.match(assistant, /evidenceFields\.has\(field\)/, 'the endpoint must reject suggestions without field-specific evidence');
assert.match(assistant, /AI_QUOTA_EXCEEDED/, 'the endpoint must report quota exhaustion without a paid fallback');
assert.match(page, /handleProgramAnalysis/, 'the existing narrative program analysis must remain available');
assert.match(page, /sourceInfo: assistantSourceInfo \|\| undefined/, 'narrative programme analysis must receive the researched sources as context');
assert.match(page, /const canEditShows = !!currentUser/, 'drawer add navigation must be permission-gated');
assert.match(page, /\.\.\.\(canEditShows \? \[\{ key: 'add'/, 'drawer must omit the add item when the current user cannot edit');
assert.match(page, /\{canEdit && <MobileNavBtn label="افزودن"/, 'mobile bottom navigation must hide the add button for viewers');
assert.match(page, /canEdit=\{canEdit\}/, 'mobile bottom navigation must receive the effective edit permission');
assert.match(centralAssistant, /authenticateCentralRequest/, 'central Smart Assistant must authenticate against D1 sessions');
assert.match(centralAssistant, /hasCentralPermission\(user, 'edit_shows'\)/, 'central Smart Assistant must require edit permission');
assert.match(centralAssistant, /smart_assistant_rate_limits/, 'central Smart Assistant must enforce a per-user D1 rate limit');
assert.match(centralAssistant, /DEFAULT_WORKERS_AI_MODEL/, 'central Smart Assistant must retain the Cloudflare Workers AI model');
assert.match(centralAssistant, /evidenceFields\.has\(field\)/, 'central Smart Assistant must preserve field-level evidence validation');
assert.match(centralAssistant, /@cf\/meta\/llama-3\.3-70b-instruct-fp8-fast/, 'central Smart Assistant must use the stronger Workers AI model');
assert.match(centralAssistant, /FIELD_EVIDENCE_TERMS/, 'decor and format evidence must be checked against field-specific vocabulary');
assert.match(centralAssistant, /fieldTerms\.test/, 'a source quote must contain terms relevant to the field it is used to support');
assert.match(centralAssistant, /value\.field === 'name' \? 3 : 12/, 'short exact programme titles must not be rejected by the prose evidence length threshold');
assert.match(centralAssistant, /findStructuredLine/, 'the assistant must independently extract explicit fields from structured source text');
assert.match(centralAssistant, /structuredMatches\.has\(field\)/, 'an exact current title or source value must be verifiable without relying on model-generated evidence');
assert.match(centralAssistant, /structuredSuggestions\[field\]/, 'missing country, network or format values may be proposed only from explicit source fields');
assert.match(centralAssistant, /networkIsPlaceholder/, 'generic source placeholders must not block a verified network suggestion');
assert.ok(fetchShowInfo.includes("fetchProgramResearch(title: string, expectedImdbId = '')"), 'research resolver must accept the requested IMDb title ID');
assert.ok(fetchShowInfo.includes("entry?.show?.externals?.imdb || '').trim().toLowerCase() === expectedId"), 'TV catalogue results must match the exact IMDb ID when one is available');
assert.ok(fetchShowInfo.includes('exactMatches.length === 1'), 'ambiguous title-only TV catalogue matches must be rejected');
assert.ok(fetchShowInfo.includes('fetchProgramResearch(researchTitle, isImdb ? imdbId'), 'IMDb URL research must carry the exact title ID into catalogue matching');
assert.ok(fetchShowInfo.includes('?item wdt:P345 "' + imdbId + '".'), 'Wikidata research must resolve the entity by exact IMDb identifier');
assert.ok(fetchShowInfo.includes('facts.wikidataImdbId = imdbId'), 'the exact IMDb match must be recorded with the Wikidata evidence');
assert.ok(centralAssistant.includes("source: ['tv_catalogue', 'wikipedia', 'wikidata'"), 'network evidence may use exact-ID Wikidata records');
assert.match(centralAssistant, /خلاصه داستان، معرفی شخصیت‌ها، زندگی‌نامه، تاریخچه پخش و متن عمومی معرفی برنامه هرگز مدرک دکور نیست/, 'plot and biography text must never be accepted as decor evidence');
assert.match(programAnalysis, /removeContradictedDecorAbsenceClaims/, 'narrative analysis must not claim a populated decor field is absent');
assert.match(programAnalysis, /مقادیر ثبت‌شده در فرم آرشیو/, 'analysis must disclose the exact decor values it received before discussing uncertainty');
assert.match(programAnalysis, /Guest\/host mentions and broadcast frequency/, 'guest mentions and broadcast frequency must not be treated as programme-format evidence');\nassert.match(programAnalysis, /Country of origin یا Country فقط کشور مبدأ را ثابت می‌کند/, 'country of origin must not be misreported as broadcast territory');
const formatEvidenceGate = programAnalysis.match(/const hasFormatEvidence = [\\s\\S]*?;/)?.[0] || '';
assert.ok(formatEvidenceGate, 'the programme-format evidence gate must exist');
assert.doesNotMatch(formatEvidenceGate, /میزبان|مهمان|روزانه|weekday/i, 'generic host/guest mentions and broadcast frequency must not establish programme structure');


process.stdout.write('PASS: Smart Assistant UI submits research evidence, shows citations, and applies suggestions only after approval.\n');
