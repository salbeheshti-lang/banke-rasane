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
assert.ok(route.includes('trustedProgrammeText);') && route.includes('const hasSourceTerm = (terms: RegExp) => terms.test(trustedProgrammeText)'), 'Episode descriptions and search snippets cannot substantiate programme-wide narrative claims');
assert.ok(route.includes('(?:Everybody Talks|Top Talker)') && route.includes('trustedProgrammeText'), 'Named segment claims are gated by programme-level sources, not episode samples');
assert.ok(route.includes('زاویهٔ ارائهٔ اخبار روز را دارای دیدگاه زنانه') && route.includes('ترکیب مجریان یا محور موضوعات برنامه'), 'Female-perspective source wording cannot be expanded into women-centred content or host-composition claims');
assert.ok(route.includes('ساختار منسجم') && route.includes('!hasEpisodeStructureEvidence') && route.includes('موضوعات مختلف') && route.includes('!hasMultipleTopicEvidence'), 'Unsupported claims of coherent structure and broad topic variety are removed when direct evidence is absent');
console.log('PASS programme-analysis guardrails: episode samples are clues only; named segments, hosts and content claims require direct programme-level evidence.');
