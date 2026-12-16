import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route = readFileSync(new URL('../src/app/api/central/v1/program-analysis/route.ts', import.meta.url), 'utf8');
const page = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
const programmeEvidenceStart = route.indexOf('const trustedProgrammeText = researchSources');
const programmeEvidenceEnd = route.indexOf('const hasDirectGuestEvidence', programmeEvidenceStart);
assert.ok(programmeEvidenceStart >= 0 && programmeEvidenceEnd > programmeEvidenceStart, 'Programme-level trusted evidence must be explicitly defined');
const programmeEvidence = route.slice(programmeEvidenceStart, programmeEvidenceEnd);
assert.ok(!programmeEvidence.includes('tvmaze_episode_sample'), 'Episode samples must not prove programme-wide content or identity claims');

const structureStart = route.indexOf('const hasEpisodeStructureEvidence =');
const structureEnd = route.indexOf('const hasFormatEvidence =', structureStart);
assert.ok(structureStart >= 0 && structureEnd > structureStart, 'Explicit structure evidence gate must exist');
const structureGate = route.slice(structureStart, structureEnd);
assert.ok(!structureGate.includes('hasEpisodeSampleEvidence'), 'A sampled episode list cannot unlock official segment/rundown claims');
assert.ok(structureGate.includes('official_programme_page') && structureGate.includes('official_broadcaster_page'), 'Official programme sources may support directly documented structure');

assert.ok(route.includes('const hasMultipleHostEvidence =') && route.includes('!hasMultipleHostEvidence'), 'Multiple-host claims require direct evidence listing more than one host');
const providerStart = route.indexOf('function getAI()');
const providerEnd = route.indexOf('function safeText', providerStart);
assert.ok(providerStart >= 0 && providerEnd > providerStart, 'AI provider selection must be explicit');
const providerConfig = route.slice(providerStart, providerEnd);
assert.ok(providerConfig.includes('env.DEEPSEEK_API_KEY') && providerConfig.includes('process.env.DEEPSEEK_API_KEY'), 'DeepSeek key must be read from Worker Secrets or server environment');
assert.ok(providerConfig.includes('env.AI') && providerConfig.includes('typeof env.AI.run') && route.includes('getWorkersAI'), 'Cloudflare Workers AI binding is available only as a secondary provider');
assert.ok(route.includes("https://api.deepseek.com/chat/completions") && route.includes("model: DEEPSEEK_MODEL") && route.includes("response_format: { type: 'json_object' }"), 'DeepSeek analysis requests must use the chat-completions JSON mode');
assert.ok(route.includes("provider: ai.kind === 'deepseek' ? 'deepseek' : 'cloudflare-workers-ai'") && route.includes("model: ai.kind === 'deepseek' ? DEEPSEEK_MODEL : TEXT_MODEL"), 'Successful analysis identifies the actual provider and model');
assert.ok(route.includes("AI_DEEPSEEK_QUOTA_EXCEEDED") && route.includes("AI_DEEPSEEK_AUTH_FAILED") && route.includes("AI_DEEPSEEK_KEY_MISSING"), 'DeepSeek quota, key and authentication failures must be classified explicitly');
assert.ok(route.includes('temporarilyUnavailable') && route.includes('getWorkersAI()') && route.includes('DeepSeek unavailable; using Cloudflare Workers AI fallback'), 'Workers AI fallback is restricted to genuine DeepSeek availability failures and is logged');
assert.ok(!route.includes('buildRuleBasedAnalysis(fallbackCurrent)'), 'A deterministic checklist is never presented as an AI analysis');
assert.match(route, /proposedFields/, 'the analysis must return independent field proposals separately from current-field reviews');
assert.match(route, /fieldReviews همیشه آرایه خالی باشد/, 'the report preserves the established narrative structure instead of generating 13 filler rows');
assert.match(route, /const fieldReviews: any\[\] = \[\]/, 'the UI receives no synthetic per-field review rows');
assert.doesNotMatch(route, /modelFieldReviewCount|پاسخ مدل برای این فیلد ناقص است/, 'omitted field reviews are not disguised as analysis');
assert.match(route, /ایجاد ساختار تکرارشونده\|ایجاد بخش/, 'generic invented programme-structure recommendations are rejected');
assert.match(route, /مقدار فعلی فرم هرگز شاهد صحت یا مبنای پیشنهاد نیست/, 'current form values must not steer independent field research');
assert.match(route, /allowedSourceUrls/, 'each actionable proposal must cite an exact URL from the retrieved research bundle');
assert.match(route, /formatEvidenceSources/, 'format proposals must cite a source with explicit programme-format evidence');
assert.match(route, /decorEvidenceSources/, 'decor proposals must cite a programme-specific decor or studio source');
assert.ok(route.includes("if (DECOR_FIELDS.includes(key as typeof DECOR_FIELDS[number])) return false"), 'unverified current decor values are excluded from trusted current-field context');
assert.match(route, /const DECOR_FIELDS = \[[^\]]*'summary'/, 'the decor summary must be evidence-gated as a decor field');
assert.match(route, /item\.field === 'summary'.*current\.country/, 'a country-of-origin value must not be treated as an existing decor summary');
assert.ok(route.includes("source.topic === 'decor'") && route.includes("'international_page_metadata'"), 'decor proposals require inspected pages from decor-focused research');
assert.match(route, /studio set|studio audience|set design|stage design/, 'decor evidence requires explicit studio or stage design context');
assert.match(route, /const hasDecorEvidence = decorSourceEvidence/, 'a gallery image or existing form value alone cannot unlock decor claims');
assert.ok(route.includes('const hasDecorInput = DECOR_FIELDS.some'), 'existing decor values remain available only for the explanatory no-evidence warning');

assert.match(route, /operationalCapacitySources/, 'operating capacity proposals must cite explicit seating or capacity evidence');
assert.match(route, /ایجاد ساختار تکرارشونده|ایجاد بخش(?:های)? ثابت|استفاده از مهمانان مختلف/, 'generic invented programme-structure recommendations are filtered from actionable recommendations');
assert.match(route, /!proposedValue \|\| !evidence \|\| !rationale \|\| sourceUrls\.length === 0/, 'unsupported or uncited field proposals must be rejected');

assert.ok(route.includes('trustedProgrammeText);') && route.includes('const hasSourceTerm = (terms: RegExp) => terms.test(trustedProgrammeText)'), 'Episode descriptions and search snippets cannot substantiate programme-wide narrative claims');
assert.ok(route.includes('(?:Everybody Talks|Top Talker)') && route.includes('trustedProgrammeText'), 'Named segment claims are gated by programme-level sources, not episode samples');
assert.ok(route.includes('زاویهٔ ارائهٔ اخبار روز را دارای دیدگاه زنانه') && route.includes('ترکیب مجریان یا محور موضوعات برنامه'), 'Female-perspective source wording cannot be expanded into women-centred content or host-composition claims');
assert.ok(route.includes('ساختار منسجم') && route.includes('!hasEpisodeStructureEvidence') && route.includes('موضوعات مختلف') && route.includes('!hasMultipleTopicEvidence'), 'Unsupported claims of coherent structure and broad topic variety are removed when direct evidence is absent');
assert.match(page, /applyProgramAnalysisSection\s*=\s*\(section:\s*'content'\s*\|\s*'format'\s*\|\s*'decor'/, 'analysis can be applied independently by report section');
assert.match(page, /content:\s*\['name',\s*'descriptionFa',\s*'category',\s*'source',\s*'country'\]/, 'content analysis maps only to related archive fields');
assert.match(page, /format:\s*\['format'\]/, 'format analysis maps only to the programme format field');
assert.match(page, /decor:\s*\['style',\s*'layout',\s*'elements',\s*'materials',\s*'colors',\s*'summary',\s*'operationalCapacity'\]/, 'decor analysis maps only to decor fields');
assert.match(page, /اعمال پیشنهادهای بخش محتوایی به فیلدهای مربوط/, 'content section has its own apply action');
assert.match(page, /اعمال پیشنهاد ساختار به فیلد مربوط/, 'format section has its own apply action');
assert.match(page, /اعمال پیشنهادهای دکور به فیلدهای مربوط/, 'decor section has its own apply action');
assert.match(page, /goToProgramAnalysisSection/, 'analysis sections provide direct navigation to their corresponding form fields');
assert.match(page, /رفتن به فیلدهای دکور و تصاویر/, 'decor analysis provides a direct-entry action to decor fields and images');
assert.match(page, /تحلیل محتوایی و هویت برنامه/ && /تحلیل ساختار و فرمت برنامه/ && /تحلیل دکور و بهره‌برداری/, 'the established report sections remain separately visible');
assert.doesNotMatch(page, /اعمال گزینه‌های تیک‌خورده به فرم/, 'the report no longer forces users into a global checkbox proposal panel');

console.log('PASS programme-analysis guardrails and provider routing: structure claims require direct evidence; configured DeepSeek is preferred over Workers AI and quota errors are explicit.');
