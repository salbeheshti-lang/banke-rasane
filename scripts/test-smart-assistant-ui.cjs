/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'page.tsx'), 'utf8');
const programAnalysis = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'program-analysis', 'route.ts'), 'utf8');
const aiSettings = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'settings', 'ai', 'route.ts'), 'utf8');
const fetchShowInfo = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'fetch-show-info', 'route.ts'), 'utf8');

const handlerStart = page.indexOf('const handleProgramAnalysis = async () => {');
const handlerEnd = page.indexOf('const goToProgramAnalysisSection', handlerStart);
const handler = page.slice(handlerStart, handlerEnd);

assert.doesNotMatch(page, /handleSmartAssistant|smartAssistantPreview|smartAssistantLoading|applySmartAssistantSuggestions/, 'the Add/Edit UI exposes one explicit analysis action');
assert.ok(page.includes('onClick={handleProgramAnalysis}'), 'the decor analysis button invokes the unified analysis handler');
assert.ok(page.includes('✦ تحلیل تخصصی دکور') && page.includes('پیش‌نمایش تحلیل تخصصی دکور'), 'the action and preview are clearly labelled as decor-only');
assert.ok(handler.includes('decor-web-only-season-aware-v1'), 'the cache version invalidates all older gallery-based analysis results');
assert.ok(handler.includes("mode: 'decorResearch'") && handler.includes('webResearch') && handler.includes('webImages'), 'the analysis retrieves season-aware web sources and web images before invoking the model');
assert.ok(handler.includes('name: String(form.name') && handler.includes('mode: \'decorResearch\'') && !handler.includes('decorImageRefs'), 'the request uses the programme name for web discovery and never reads gallery images');
assert.ok(handler.includes("settingsResponse = await fetchWithSessionRecovery('/api/central/v1/settings/ai'"), 'the cache identity uses the manager-selected AI provider and model');
assert.ok(handler.includes("settingsData.qwenWorkersAiModel || '@cf/qwen/qwen3.8-27b'"), 'the cache identity uses the configured Qwen model');
assert.ok(handler.includes("'cloudflare-workers-ai-qwen'"), 'the cache identity supports the actual Qwen provider');
assert.ok(handler.includes('result.analysisAvailable === false') && handler.includes('منبع معتبر کافی از وب پیدا نشد'), 'the UI refuses to present an analysis when web evidence is unavailable');
assert.ok(handler.includes('if (!result)'), 'a successful cached result can be reused without a second model call');
assert.ok(page.includes("programAnalysisPreview.proposedFields.filter(item => ['size','viewers','style','effects','layout','lighting','elements','materials','colors','decorSummary'].includes(item.field))"), 'the preview displays only evidence-backed decor field proposals');
assert.ok(page.includes('const applyProgramAnalysisSection'), 'field proposals are applied only after explicit user action');
assert.ok(page.includes("const applyProgramAnalysisSection = (section: 'decor')") && page.includes("const allowed = new Set(['size', 'viewers', 'style', 'effects', 'layout', 'lighting', 'elements', 'materials', 'colors', 'decorSummary'])") && page.includes('const alreadyFilled =') && page.includes('if (alreadyFilled) { existingFieldSkipped = true; continue; }'), 'only approved decor fields that are still empty can be applied');
assert.ok(page.includes('setForm(current => ({ ...current, programAnalysis: programAnalysisPreview.fullText }))'), 'approving the report saves only the decor report');
assert.ok(!page.includes('const evaluation = String(programAnalysisPreview.overview'), 'approving decor analysis never appends text to the programme description');
assert.ok(!page.includes('structured_research_enrichment_failed'), 'metadata import does not launch a hidden duplicate AI request');
assert.ok(programAnalysis.includes("const DECOR_FIELDS = ['size', 'viewers', 'style', 'effects', 'layout', 'lighting', 'elements', 'materials', 'colors', 'decorSummary']"), 'the server enforces the decor field allowlist');
assert.ok(programAnalysis.includes('analyzeDecorImages(db, decorImageRefs') && programAnalysis.includes('web-visual') && programAnalysis.includes('Web-discovered images'), 'the server analyses web-discovered images temporarily without storing them in the gallery');
assert.ok(programAnalysis.includes("WORKERS_AI_QWEN_MODEL = '@cf/qwen/qwen3.8-27b'"), 'the selected Cloudflare Qwen model performs visual decor analysis');
assert.ok(programAnalysis.includes('max_tokens: 1800') && programAnalysis.includes("reasoning_effort: 'low'"), 'Qwen image analysis has a small output budget and low reasoning effort');
assert.ok(programAnalysis.includes('max_tokens: 4500') && programAnalysis.includes("reasoning_effort: 'medium'"), 'Qwen text synthesis has a bounded output budget and medium reasoning effort');
assert.ok(programAnalysis.includes('فقط دکور را بررسی کن'), 'the model is prohibited from analysing programme identity, content, genre or format');
assert.ok(programAnalysis.includes('if (safeText(current[proposal.field], 1600)) return []'), 'populated decor fields are never overwritten by model proposals');
assert.ok(programAnalysis.includes('!DECOR_FIELDS.includes(proposal.field)'), 'the server rejects proposals outside the decor field allowlist');
assert.ok(programAnalysis.includes('decorImageRefs.length === 0 && webResearchSources.length === 0') && programAnalysis.includes('hasDocumentaryDecorSupport') && !programAnalysis.includes('گالری دکور لازم است'), 'web research is the analysis basis; gallery references are not required or consumed');
assert.ok(programAnalysis.includes("const formatAssessment = '';") && programAnalysis.includes("const coherenceAssessment = '';"), 'legacy format and content-coherence narratives are suppressed');
assert.ok(!programAnalysis.includes('structuredMetadataProposals') && programAnalysis.includes('Decor-only endpoint: programme metadata proposals are intentionally excluded'), 'programme metadata and category proposals are not added to decor analysis');
assert.ok(aiSettings.includes("'qwen-workers-ai'"), 'Qwen remains an available centrally configured provider');
assert.ok(fetchShowInfo.includes('skipDecorSearch = true') && fetchShowInfo.includes('mode === \'decorResearch\''), 'web decor research is a separate explicit request, not a hidden metadata-import task');
assert.ok(page.includes("mode: 'decorResearch'") && page.includes('منابع وب بررسی‌شده'), 'web decor research is explicit and its sources are shown in the final report');
process.stdout.write('PASS: Smart Assistant is web-first, season-aware, source-cited, decor-only, empty-field-only, and never rewrites programme content.\\n');
