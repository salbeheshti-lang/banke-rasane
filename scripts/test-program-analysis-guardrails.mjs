import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route = readFileSync(new URL('../src/app/api/central/v1/program-analysis/route.ts', import.meta.url), 'utf8');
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
assert.ok(providerConfig.indexOf('env.DEEPSEEK_API_KEY') >= 0 && providerConfig.indexOf('env.DEEPSEEK_API_KEY') < providerConfig.indexOf('env.AI'), 'Configured DeepSeek secret must be preferred over the exhausted Workers AI binding');
assert.ok(route.includes("https://api.deepseek.com/chat/completions") && route.includes("model: DEEPSEEK_MODEL") && route.includes("response_format: { type: 'json_object' }"), 'DeepSeek analysis requests must use the chat-completions JSON mode');
assert.ok(route.includes("provider: ai.kind === 'deepseek' ? 'deepseek' : 'cloudflare-workers-ai'"), 'Analysis result must identify the actual provider');
assert.ok(route.includes("if (response.status === 402 || response.status === 429) throw new Error('AI_QUOTA_EXCEEDED')"), 'DeepSeek balance/rate-limit failures must be normalized without silently fabricating an AI analysis');

assert.ok(route.includes('trustedProgrammeText);') && route.includes('const hasSourceTerm = (terms: RegExp) => terms.test(trustedProgrammeText)'), 'Episode descriptions and search snippets cannot substantiate programme-wide narrative claims');
assert.ok(route.includes('(?:Everybody Talks|Top Talker)') && route.includes('trustedProgrammeText'), 'Named segment claims are gated by programme-level sources, not episode samples');
assert.ok(route.includes('زاویهٔ ارائهٔ اخبار روز را دارای دیدگاه زنانه') && route.includes('ترکیب مجریان یا محور موضوعات برنامه'), 'Female-perspective source wording cannot be expanded into women-centred content or host-composition claims');
assert.ok(route.includes('ساختار منسجم') && route.includes('!hasEpisodeStructureEvidence') && route.includes('موضوعات مختلف') && route.includes('!hasMultipleTopicEvidence'), 'Unsupported claims of coherent structure and broad topic variety are removed when direct evidence is absent');
console.log('PASS programme-analysis guardrails and provider routing: structure claims require direct evidence; configured DeepSeek is preferred over Workers AI and quota errors are explicit.');
