import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route = readFileSync(new URL('../src/app/api/central/v1/program-analysis/route.ts', import.meta.url), 'utf8');
const page = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
const decorFields = ['size', 'viewers', 'style', 'effects', 'layout', 'lighting', 'elements', 'materials', 'colors', 'decorSummary'];

assert.ok(route.includes('authenticateCentralRequest') && route.includes("user.role !== 'manager'") && route.includes('program_analysis_rate_limits'), 'Central decor analysis remains authenticated, permission-gated and rate-limited');
assert.ok(route.includes("const DECOR_FIELDS = ['size', 'viewers', 'style', 'effects', 'layout', 'lighting', 'elements', 'materials', 'colors', 'decorSummary']"), 'Only the approved decor fields are editable by the analysis');
assert.ok(route.includes('analyzeDecorImages(db, decorImageRefs') && route.includes('decorImageAssessments'), 'The real decor gallery images are inspected before any field proposal');
assert.ok(route.includes("visionProvider === 'qwen-workers-ai' ? WORKERS_AI_QWEN_MODEL") && route.includes("WORKERS_AI_QWEN_MODEL = '@cf/qwen/qwen3.8-27b'"), 'The configured Qwen vision model is used for decor images');
assert.ok(route.includes('max_tokens: 1800') && route.includes("reasoning_effort: 'low'"), 'Each Qwen image batch has a bounded output budget and low reasoning effort');
assert.ok(route.includes("if (!decorImageEvidence && decorEvidenceSources.length === 0)") && route.includes('برای تحلیل واقعی دکور، ابتدا دست‌کم یک عکس معتبر'), 'No photo and no approved documentary evidence means no model-generated decor analysis');
assert.ok(route.includes('تو تحلیلگر تخصصی دکور') && route.includes('فقط دکور را بررسی کن') && route.includes('ابعاد دقیق، مساحت، تعداد صندلی'), 'The model prompt is explicitly decor-only and forbids unsupported exact specifications');
assert.ok(route.includes('فقط فیلدهای خالی دکور را پیشنهاد کن') && route.includes('مقادیر موجود را بازنویسی یا جایگزین نکن'), 'Only empty decor fields may be proposed; existing values are preserved');
assert.ok(route.includes('!DECOR_FIELDS.includes(proposal.field)'), 'The server rejects any proposed field outside the decor allowlist');
assert.ok(route.includes("const formatAssessment = '';") && route.includes("const overview = '';") && route.includes("const identityAssessment = '';") && route.includes("const coherenceAssessment = '';"), 'Content, identity, format and coherence reports are suppressed');
assert.ok(route.includes("selectedTextProvider === 'qwen-workers-ai'") && route.includes('max_tokens: 4500') && route.includes("reasoning_effort: 'medium'"), 'The Qwen text synthesis call uses a bounded output budget and medium reasoning');
assert.ok(!route.includes('buildRuleBasedAnalysis(fallbackCurrent)'), 'Quota or provider failure is never disguised as a successful AI report');
assert.ok(page.includes('decor-only-qwen-v13') && page.includes('decorImageRefs: canAnalyzeDecor(form)'), 'The UI cache and request fingerprint include the decor image references');
const manualAnalysisStart = page.indexOf('const handleProgramAnalysis = async () => {');
const manualAnalysisEnd = page.indexOf('const goToProgramAnalysisSection', manualAnalysisStart);
const manualAnalysis = page.slice(manualAnalysisStart, manualAnalysisEnd);
assert.ok(manualAnalysisStart >= 0 && manualAnalysisEnd > manualAnalysisStart && manualAnalysis.includes("style: form.style || ''") && manualAnalysis.includes("decorSummary: form.decorSummary || ''") && !manualAnalysis.includes('descriptionFa: form.descriptionFa') && !manualAnalysis.includes('categoryOptions'), 'The manual request sends decor fields only, not programme narrative fields');
assert.ok(!page.includes('structured_research_enrichment_failed'), 'IMDb/Wikipedia metadata import no longer launches a hidden duplicate AI analysis request');
assert.ok(page.includes('✦ تحلیل تخصصی دکور') && page.includes('پیش‌نمایش تحلیل تخصصی دکور'), 'The user-facing action and preview clearly identify decor-only analysis');
assert.ok(page.includes("setForm(current => ({ ...current, programAnalysis: programAnalysisPreview.fullText }))") && !page.includes('const evaluation = String(programAnalysisPreview.overview'), 'Approving the report does not rewrite the programme description');
console.log('PASS decor-only analysis guardrails: Qwen image inspection, evidence-bound empty-field proposals, no unsupported guesses, and no background duplicate analysis.');
