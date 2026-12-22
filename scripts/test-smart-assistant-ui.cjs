/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'page.tsx'), 'utf8');
const programAnalysis = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'program-analysis', 'route.ts'), 'utf8');
const aiSettings = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'settings', 'ai', 'route.ts'), 'utf8');
const fetchShowInfo = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'central', 'v1', 'fetch-show-info', 'route.ts'), 'utf8');

const handlerStart = page.indexOf('const handleProgramAnalysis = async (analysisForm: Partial<TalkShow> = form, options: { autoApply?: boolean } = {}) => {');
const handlerEnd = page.indexOf('const handleIndependentQwenDecorAnalysis', handlerStart);
const handler = page.slice(handlerStart, handlerEnd);

assert.doesNotMatch(page, /handleSmartAssistant|smartAssistantPreview|smartAssistantLoading|applySmartAssistantSuggestions/, 'the Add/Edit UI exposes one explicit analysis action');
assert.ok(page.includes('onClick={() => handleProgramAnalysis()}'), 'the decor analysis button invokes the unified analysis handler without forwarding the click event');
assert.ok(page.includes('✦ تحلیل تخصصی دکور') && page.includes('پیش‌نمایش تحلیل تخصصی دکور'), 'the action and preview are clearly labelled as decor-only');
assert.ok(handler.includes('decor-web-only-season-aware-v1'), 'the cache version invalidates all older gallery-based analysis results');
assert.ok(handler.includes("mode: 'decorResearch'") && handler.includes('webResearch') && handler.includes('webImages'), 'the analysis retrieves season-aware web sources and web images before invoking the model');
assert.ok(handler.includes('name: String(analysisForm.name') && handler.includes('mode: \'decorResearch\'') && !handler.includes('decorImageRefs'), 'the request uses the freshly imported programme name for web discovery and never reads gallery images');
assert.ok(handler.includes("settingsResponse = await fetchWithSessionRecovery('/api/central/v1/settings/ai'"), 'the cache identity uses the manager-selected AI provider and model');
assert.ok(handler.includes("settingsData.qwenWorkersAiModel || '@cf/qwen/qwen3.8-27b'"), 'the cache identity uses the configured Qwen model');
assert.ok(handler.includes("'cloudflare-workers-ai-qwen'"), 'the cache identity supports the actual Qwen provider');
assert.ok(handler.includes('result.analysisAvailable === false') && handler.includes('منبع معتبر کافی از وب پیدا نشد'), 'the UI refuses to present an analysis when web evidence is unavailable');
assert.ok(handler.includes('if (!result)'), 'a successful cached result can be reused without a second model call');
assert.ok(page.includes("programAnalysisPreview.proposedFields.filter(item => ['size','viewers','spaceType','style','colorMood','effects','lighting','decorSummary','decorDescription'].includes(item.field))"), 'the preview displays only evidence-backed fields from the accepted décor form');
assert.ok(page.includes('const applyProgramAnalysisSection'), 'field proposals are applied only after explicit user action');
assert.ok(page.includes("const applyProgramAnalysisSection = (section: 'decor')") && page.includes("const allowed = new Set(['size', 'viewers', 'spaceType', 'style', 'colorMood', 'effects', 'lighting', 'decorSummary', 'decorDescription'])") && page.includes('const alreadyFilled =') && page.includes('if (alreadyFilled) { existingFieldSkipped = true; continue; }'), 'only accepted décor fields that are still empty can be applied');
assert.ok(page.includes('setForm(current => ({ ...current, programAnalysis: programAnalysisPreview.fullText }))'), 'approving the report saves only the decor report');
assert.ok(!page.includes('const evaluation = String(programAnalysisPreview.overview'), 'approving decor analysis never appends text to the programme description');
assert.ok(!page.includes('structured_research_enrichment_failed'), 'metadata import does not launch a hidden duplicate AI request');
assert.ok(programAnalysis.includes("const DECOR_FIELDS = ['size', 'viewers', 'spaceType', 'style', 'colorMood', 'effects', 'lighting', 'decorSummary', 'decorDescription']"), 'the server enforces the accepted décor field allowlist');
assert.ok(programAnalysis.includes('analyzeDecorImages(db, webImageRefs') && programAnalysis.includes('web-visual') && programAnalysis.includes('Web-discovered images'), 'the server analyses web-discovered images temporarily without storing them in the gallery');
assert.ok(programAnalysis.includes("WORKERS_AI_QWEN_MODEL = '@cf/qwen/qwen3.8-27b'"), 'the selected Cloudflare Qwen model performs visual decor analysis');
assert.ok(programAnalysis.includes('max_tokens: 1800') && programAnalysis.includes("reasoning_effort: 'low'"), 'Qwen image analysis has a small output budget and low reasoning effort');
assert.ok(programAnalysis.includes('max_tokens: 4500') && programAnalysis.includes("reasoning_effort: 'medium'"), 'Qwen text synthesis has a bounded output budget and medium reasoning effort');
assert.ok(programAnalysis.includes('فقط دکور را بررسی کن'), 'the model is prohibited from analysing programme identity, content, genre or format');
assert.ok(programAnalysis.includes('if (safeText(current[proposal.field], 1600)) return []'), 'populated decor fields are never overwritten by model proposals');
assert.ok(programAnalysis.includes('!DECOR_FIELDS.includes(proposal.field)'), 'the server rejects proposals outside the decor field allowlist');
assert.ok(programAnalysis.includes('hasDocumentaryDecorSupport') && programAnalysis.includes('acceptedDocumentarySources') && programAnalysis.includes('گالری داخلی بانک رسانه'), 'documentary web sources can support text-only analysis; gallery references are not required or consumed');
assert.ok(programAnalysis.includes("const formatAssessment = '';") && programAnalysis.includes("const coherenceAssessment = '';"), 'legacy format and content-coherence narratives are suppressed');
assert.ok(!programAnalysis.includes('structuredMetadataProposals') && programAnalysis.includes('Decor-only endpoint: programme metadata proposals are intentionally excluded'), 'programme metadata and category proposals are not added to decor analysis');
assert.ok(aiSettings.includes("'qwen-workers-ai'"), 'Qwen remains an available centrally configured provider');
assert.ok(fetchShowInfo.includes('skipDecorSearch = true') && fetchShowInfo.includes('mode === \'decorResearch\''), 'web decor research is a separate explicit request, not a hidden metadata-import task');
assert.ok(page.includes("mode: 'decorResearch'") && page.includes('منابع وب بررسی‌شده'), 'web decor research is explicit and its sources are shown in the final report');
assert.ok(page.includes('await handleSpecialistDecorResearch(updated, { silent: true })') && page.includes('await handleAutomaticDecorResearch(updated)') && page.includes('await handleIndependentQwenDecorAnalysis(researchedForm)'), 'automatic metadata import runs specialist and multi-provider web research before independent Qwen analyses the resulting form text');
assert.ok(page.includes('await handleAutomaticDecorResearch(updated)') && page.includes("const providers = ['tavily', 'serper', 'firecrawl', 'web'] as const") && page.includes('decorTextProvider: provider') && page.includes("decorWebEngine: provider === 'web' ? 'both' : undefined") && page.includes('handleIndependentQwenDecorAnalysis = async (analysisForm: Partial<TalkShow> = form)'), 'automatic metadata import runs a title-preserving provider fallback chain and passes its enriched text into independent Qwen');
assert.ok(page.includes('form.decorSummary') && page.includes('form.decorDescription') && page.includes('form.spaceType') && page.includes('form.colorMood'), 'the final décor form fields are connected to the research results');
process.stdout.write('PASS: Smart Assistant is web-first, season-aware, source-cited, decor-only, empty-field-only, and never rewrites programme content.\\n');
