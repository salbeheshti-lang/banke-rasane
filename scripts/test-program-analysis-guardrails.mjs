import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route = readFileSync(new URL('../src/app/api/central/v1/program-analysis/route.ts', import.meta.url), 'utf8');
const independentQwenRoute = readFileSync(new URL('../src/app/api/central/v1/decor-ai-analysis/route.ts', import.meta.url), 'utf8');
const webResearchRoute = readFileSync(new URL('../src/app/api/central/v1/fetch-show-info/route.ts', import.meta.url), 'utf8');
const specialistResearchRoute = readFileSync(new URL('../src/app/api/central/v1/decor-specialist-research/route.ts', import.meta.url), 'utf8');
const developerContactRoute = readFileSync(new URL('../src/app/api/central/v1/developer-contact/route.ts', import.meta.url), 'utf8');
const page = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
const aiSettings = readFileSync(new URL('../src/app/api/central/v1/settings/ai/route.ts', import.meta.url), 'utf8');
const legacyAssistant = readFileSync(new URL('../src/app/api/central/v1/smart-assistant/route.ts', import.meta.url), 'utf8');
const legacyLocalAssistant = readFileSync(new URL('../src/app/api/smart-assistant/route.ts', import.meta.url), 'utf8');
const legacyLocalAnalysis = readFileSync(new URL('../src/app/api/program-analysis/route.ts', import.meta.url), 'utf8');
const decorFields = ['size', 'viewers', 'spaceType', 'style', 'colorMood', 'effects', 'lighting', 'decorSummary', 'decorDescription'];

assert.ok(route.includes('authenticateCentralRequest') && route.includes("user.role !== 'manager'") && route.includes('program_analysis_rate_limits'), 'Central decor analysis remains authenticated, permission-gated and rate-limited');
assert.ok(route.includes("const DECOR_FIELDS = ['size', 'viewers', 'spaceType', 'style', 'colorMood', 'effects', 'lighting', 'decorSummary', 'decorDescription']"), 'Only the accepted décor form fields are editable by the analysis');
assert.ok(route.includes('analyzeDecorImages(db, webImageRefs') && route.includes('decorImageAssessments'), 'Temporary web-discovered decor images are inspected before any field proposal');
assert.ok(route.includes("visionProvider === 'qwen-workers-ai' ? WORKERS_AI_QWEN_MODEL") && route.includes("WORKERS_AI_QWEN_MODEL = '@cf/qwen/qwen3.8-27b'"), 'The configured Qwen vision model is used for decor images');
assert.ok(aiSettings.includes('ALLOWED_DECOR_PROVIDERS') && aiSettings.includes('decorProvider') && aiSettings.includes('textProvider = decorProvider') && aiSettings.includes('visionProvider = decorProvider'), 'One manager-selected provider is synchronized across all decor analysis stages');
assert.ok(route.includes('const hasDecorEvidence = decorImageEvidence || documentaryDecorSources.length > 0;') && route.includes('const sourceCatalog =') && route.includes('hasDocumentaryDecorSupport') && !route.includes('decorTextSources') && !route.includes('decorInspirationSources'), 'Only verified web images and inspected web source pages can support decor proposals');
assert.ok(route.includes('current.name') && route.includes('webResearchSources') && route.includes('seasonPlan'), 'The AI receives programme identity only as web-search context and season attribution, not as a substitute for visual evidence');
assert.ok(webResearchRoute.includes('api.tvmaze.com/singlesearch/shows') && webResearchRoute.includes("result.strategy = 'latest_two_seasons'") && webResearchRoute.includes("result.strategy = 'long_running_timeline'"), 'The web research discovers season counts and selects either the latest two seasons or a long-running timeline');
assert.ok(webResearchRoute.includes("mode === 'decorResearch'") && webResearchRoute.includes('fetchDecorWebResearch') && webResearchRoute.includes('isLowTrustDecorSourceHost'), 'The independent web research mode filters low-trust sources and does not depend on the gallery');
assert.ok(webResearchRoute.includes('function cleanDecorPublisherText') &&
  webResearchRoute.includes('metacritic\\.com') && webResearchRoute.includes('scad\\.edu') &&
  webResearchRoute.includes('credits?') && webResearchRoute.includes('faculty') &&
  webResearchRoute.includes('directTitleEvidence') && webResearchRoute.includes('concreteDesignDetails'),
  'décor source acceptance must reject credits, faculty biographies and generic programme copy while retaining explicit programme set-design evidence');
assert.ok(webResearchRoute.includes('relevantInspected = inspected.filter') &&
  webResearchRoute.includes('.sort((a, b) =>') &&
  webResearchRoute.includes('cleanDecorPublisherText(entry.pageText)'),
  'verified décor sources must be ranked by direct set-design relevance and cleaned before translation/excerpt display');

assert.ok(webResearchRoute.includes("const rawBodyText = [item.snippet, item.pageText]") &&
  webResearchRoute.includes("const directTitleEvidence = identityInTitle &&") &&
  webResearchRoute.includes("normalizedNames.some(identity => normalizedSentence.includes(identity)) && designSentence.test(sentence)") &&
  webResearchRoute.includes("pageText: entry.pageText,"),
  'programme identity and physical set-design evidence must be linked in the same title or sentence; the validator must receive untrimmed publisher text');
assert.ok(webResearchRoute.includes('extractPublisherArticleText(html)') &&
  webResearchRoute.includes(".replace(/([.!?؟;])\\s+(?=[\\p{L}\\p{N}])/gu, '$1\\n')") &&
  webResearchRoute.includes('const designEvidenceText = designEvidenceWindow.join'),
  'semantic article extraction and sentence-level décor evidence must run before filtering, ranking and translation');

assert.ok(webResearchRoute.includes('const directBodySentenceIndex = sentences.findIndex') &&
  webResearchRoute.includes('sentences.slice(Math.max(0, directBodySentenceIndex - 1)') &&
  webResearchRoute.includes('const designEvidenceText = designEvidenceWindow.join'),
  'supporting design details and designer credits must be adjacent to the programme-specific design sentence, never borrowed from unrelated page sections');
const independentEvidenceStart = independentQwenRoute.indexOf('const rawDecorEvidence = [');
const independentEvidenceEnd = independentQwenRoute.indexOf('const emptyFields =', independentEvidenceStart);
const independentEvidenceBlock = independentQwenRoute.slice(independentEvidenceStart, independentEvidenceEnd);
assert.ok(independentEvidenceStart >= 0 && independentEvidenceEnd > independentEvidenceStart &&
  independentEvidenceBlock.includes('sourceContext.existingDecorSummary') &&
  independentEvidenceBlock.includes('sourceContext.existingDecorDescription') && independentEvidenceBlock.includes('const evidenceSegments = rawDecorEvidence') && independentEvidenceBlock.includes('const evidenceText = evidenceSegments.filter') &&
  !independentEvidenceBlock.includes('sourceContext.programSummary') &&
  independentQwenRoute.includes('if (!evidenceText || !hasUsableDecorEvidence) return NextResponse.json') &&
  independentQwenRoute.includes('نام، ژانر، قالب، خلاصه عمومی') &&
  independentQwenRoute.includes('const evidenceSegments = rawDecorEvidence') && independentQwenRoute.includes('const evidenceText = evidenceSegments.filter') && independentQwenRoute.includes('hasUsableDecorEvidence'),
  'independent Qwen must not turn a programme synopsis, genre, network or studio mention into décor evidence');

assert.ok(route.includes('seasonCoverageNote') && route.includes('missingSeasons'), 'The report discloses which target seasons have verifiable web evidence');
assert.ok(route.includes("selectedTextProvider = decorImageResult.provider") && route.includes("selectedTextProvider === 'moondream-workers-ai'") && route.includes("selectedTextProvider === 'mistral-workers-ai'"), 'The final synthesis uses the same actual provider that inspected the images');
assert.ok(route.includes("visionProvider === 'moondream-workers-ai'") && route.includes("visionProvider === 'mistral-workers-ai'") && route.includes('fallbackMode'), 'Moondream and Mistral are sequential technical-failure fallbacks, not parallel reviewers');
assert.ok(route.includes("if (sharedCloudflareQuotaExhausted) {") &&
  route.includes("analyzeDecorImages(db, remainingRefs, actor, 'deepseek', remainingMetadata)") &&
  route.includes("providerOverride?: 'qwen-workers-ai'") && route.includes("'deepseek'"),
  'When Qwen exhausts the shared quota, only the remaining web images are handed to DeepSeek Vision');
const qwenSynthesisStart = route.indexOf("if (selectedTextProvider === 'qwen-workers-ai')");
const qwenSynthesisEnd = route.indexOf("} else if (selectedTextProvider === 'workers-ai'", qwenSynthesisStart);
const qwenSynthesisBlock = route.slice(qwenSynthesisStart, qwenSynthesisEnd);
const quotaFallbackStart = route.indexOf("if (quota) {", qwenSynthesisStart);
const quotaFallbackEnd = route.indexOf("} else {", quotaFallbackStart);
const quotaFallbackBlock = route.slice(quotaFallbackStart, quotaFallbackEnd);
assert.ok(route.includes("let cloudflareQuotaFallbackUsed = decorImageResult.provider === 'deepseek'") &&
  quotaFallbackStart > qwenSynthesisStart && quotaFallbackEnd > quotaFallbackStart &&
  quotaFallbackBlock.includes("cloudflareQuotaFallbackUsed = true") &&
  quotaFallbackBlock.includes("requestAI(input, deepSeekApiKey") &&
  quotaFallbackBlock.includes("'manual', 20_000") &&
  !quotaFallbackBlock.includes("WORKERS_AI_TEXT_MODEL"),
  'After shared Cloudflare quota exhaustion, only bounded DeepSeek synthesis runs; no Llama or Cloudflare fallback is allowed');
assert.ok(qwenSynthesisStart >= 0 && qwenSynthesisEnd > qwenSynthesisStart &&
  qwenSynthesisBlock.includes("requestAI(input, deepSeekApiKey") &&
  qwenSynthesisBlock.includes("Qwen با خطای فنی روبه‌رو شد") &&
  !qwenSynthesisBlock.includes("requestAI(input, '',") &&
  !qwenSynthesisBlock.includes("Llama 3.3 70B جایگزین شد"),
  'Qwen technical failures use only the configured DeepSeek fallback and do not silently switch to Llama');
assert.ok(route.indexOf("if (quota) {") < route.indexOf("if (fallbackMode === 'manual')") &&
  route.includes("requestAI(input, deepSeekApiKey, String(user.id), db, usageActor, 'deepseek-flash', 'manual', 20_000)"),
  'DeepSeek fallback after Qwen quota exhaustion is bounded to 20 seconds and never invokes Llama');
assert.ok(route.includes('sharedCloudflareQuotaExhausted') && route.includes('daily limit'), 'Cloudflare quota exhaustion is detected before any Cloudflare fallback can run');
assert.ok(route.includes('mergeAIUsage') && route.includes('visionCalls') && route.includes('synthesisCalls') && route.includes('totalCalls'), 'Per-analysis usage includes vision and synthesis calls rather than undercounting the final stage');
assert.ok(route.includes('recordAiAttemptSafe') && route.includes('recordCentralAiAttempt') &&
  route.includes("'decor-image-review'") && route.includes("'decor-report-synthesis'"),
  'Decor analysis records successful and failed provider attempts for manager/admin usage reporting');
assert.ok(independentQwenRoute.includes('recordCentralAiAttempt') &&
  independentQwenRoute.includes("'decor-qwen-independent', 'success'") &&
  independentQwenRoute.includes("'decor-qwen-independent', 'failed'"),
  'The separate Qwen-only decor analysis path records both successful and failed attempts');
assert.ok(route.includes('requestDecorClassificationText(db, image, classificationPrompt, usageActor)'), 'The separate gallery-image classification action uses the same selected provider and fallback order');
assert.ok(legacyAssistant.includes('status: 410') && legacyAssistant.includes('این مسیر قدیمی غیرفعال است') && legacyLocalAssistant.includes('status: 410') && legacyLocalAnalysis.includes('status: 410'), 'All legacy programme-wide and text-only AI routes are disabled');
assert.ok(!legacyAssistant.includes('operationalCapacity') && !legacyAssistant.includes('descriptionFa') && !legacyLocalAssistant.includes('operationalCapacity') && !legacyLocalAssistant.includes('descriptionFa') && !legacyLocalAnalysis.includes('operationalCapacity') && !legacyLocalAnalysis.includes('descriptionFa'), 'Legacy AI endpoints contain no executable programme-wide or capacity analysis');
assert.ok(page.includes('مدل اصلی تحلیل دکور') && page.includes('setVisionProvider(provider); setTextProvider(provider)') &&
  page.includes('DeepSeek Flash Vision') && page.includes('DeepSeek Flash برای گزارش متنی'),
  'The settings UI exposes one primary model and documents the DeepSeek quota handoff');
assert.ok(page.includes("body: JSON.stringify({ action: 'classify-image', imageReference })"), 'Image classification sends only the selected image, never programme identity, descriptions or external source text');
assert.ok(page.includes("const applyProgramAnalysisSection = (section: 'decor')") && page.includes('const alreadyFilled =') && page.includes('if (alreadyFilled) { existingFieldSkipped = true; continue; }'), 'The approval UI only applies decor proposals and rechecks that each field is still empty');
assert.ok(route.includes('max_tokens: 1800') && route.includes("reasoning_effort: 'low'"), 'Each Qwen image batch has a bounded output budget and low reasoning effort');
assert.ok(route.includes('runWorkersAiWithTimeout') && route.includes("'decor-report-synthesis', 35_000") &&
  route.includes("'decor-image-review', 30_000") && route.includes("AbortSignal.timeout(timeoutMs)"),
  'Qwen image and synthesis stages have bounded timeouts and emit stage-level diagnostics');
assert.ok(page.includes("currentUser.role === 'viewer' || (currentUser.isSuperAdmin && currentUser.username.trim().toLowerCase() === 'admin')") &&
  page.includes('<DeveloperSignature />'),
  'Developer contact shortcut is visible only to @admin and viewers, not other admins/managers');
assert.ok(developerContactRoute.includes("user.role === 'viewer' || (user.isSuperAdmin && user.username.trim().toLowerCase() === 'admin')") && developerContactRoute.includes('403'), 'Developer contact API is restricted to @admin and viewers only');
assert.ok(route.includes('hasDocumentaryDecorSupport') && route.includes('نبود تصویر دکور نباید مانع تحلیل منابع متنی معتبر شود') && route.includes('acceptedDocumentarySources') && !route.includes('webImageRefs.length === 0 && webResearchSources.length === 0'), 'Documentary web sources can support a limited report without images; an empty discovery result returns diagnostics instead of an early generic error');
assert.ok(route.includes('تو پژوهشگر و تحلیلگر تخصصی دکور') && route.includes('فقط دکور را بررسی کن') && route.includes('ابعاد دقیق، مساحت، تعداد صندلی') && route.includes('sourceIds'), 'The model prompt is decor-only, web-grounded and forbids unsupported exact specifications');
assert.ok(route.includes('فقط فیلدهای خالی دکور را پیشنهاد کن') && route.includes('مقادیر موجود را بازنویسی یا جایگزین نکن'), 'Only empty decor fields may be proposed; existing values are preserved');
assert.ok(route.includes('emptyDecorFields') && !route.includes('submittedDecorFields'), 'Stored BankResaneh field values are not sent to the AI model; only empty field names are shared');
assert.ok(route.includes('!DECOR_FIELDS.includes(proposal.field)'), 'The server rejects any proposed field outside the decor allowlist');
assert.ok(route.includes("const formatAssessment = '';") && route.includes("const overview = '';") && route.includes("const identityAssessment = '';") && route.includes("const coherenceAssessment = '';"), 'Content, identity, format and coherence reports are suppressed');
assert.ok(route.includes("selectedTextProvider === 'qwen-workers-ai'") && route.includes('max_tokens: 4500') && route.includes("reasoning_effort: 'medium'"), 'The Qwen text synthesis call uses a bounded output budget and medium reasoning');
assert.ok(!route.includes('buildRuleBasedAnalysis(fallbackCurrent)'), 'Quota or provider failure is never disguised as a successful AI report');
assert.ok(page.includes('decor-web-only-season-aware-v1') && page.includes("mode: 'decorResearch'") && page.includes('webImages') && page.includes('webResearch'), 'The UI cache and request fingerprint use web-discovered images and season research, never gallery references');
const manualAnalysisStart = page.indexOf('const handleProgramAnalysis = async (analysisForm: Partial<TalkShow> = form, options: { autoApply?: boolean } = {}) => {');
const manualAnalysisEnd = page.indexOf('const handleIndependentQwenDecorAnalysis', manualAnalysisStart);
const manualAnalysis = page.slice(manualAnalysisStart, manualAnalysisEnd);
assert.ok(manualAnalysisStart >= 0 && manualAnalysisEnd > manualAnalysisStart && manualAnalysis.includes("spaceType: analysisForm.spaceType || ''") && manualAnalysis.includes("style: analysisForm.style || ''") && manualAnalysis.includes("colorMood: analysisForm.colorMood || ''") && manualAnalysis.includes("decorSummary: analysisForm.decorSummary || ''") && manualAnalysis.includes("decorDescription: analysisForm.decorDescription || ''") && !manualAnalysis.includes('descriptionFa: analysisForm.descriptionFa') && !manualAnalysis.includes('categoryOptions') && !manualAnalysis.includes('sourceInfo'), 'The manual request sends only fields from the accepted décor form, not programme narrative fields');
assert.ok(manualAnalysis.includes('name: String(analysisForm.name') && manualAnalysis.includes('mode: \'decorResearch\'') && manualAnalysis.includes('body: JSON.stringify({ current: analysisCurrent })') && !manualAnalysis.includes('decorImageRefs') && !manualAnalysis.includes('analysisForm.images'), 'The manual AI request uses programme name only to discover web sources and never reads gallery images');
assert.ok(!page.includes('structured_research_enrichment_failed'), 'IMDb/Wikipedia metadata import no longer launches a hidden duplicate AI analysis request');
assert.ok(page.includes('✦ تحلیل تخصصی دکور') && page.includes('پیش‌نمایش تحلیل تخصصی دکور') && page.includes('منابع وب بررسی‌شده'), 'The user-facing action, preview and source list clearly identify web-first decor analysis');
assert.ok(page.includes("setForm(current => ({ ...current, programAnalysis: programAnalysisPreview.fullText }))") && !page.includes('const evaluation = String(programAnalysisPreview.overview'), 'Approving the report does not rewrite the programme description');
const decorResearchStart = webResearchRoute.indexOf('async function fetchDecorWebResearch');
const decorResearchEnd = webResearchRoute.indexOf('async function fetchDecorImage', decorResearchStart);
const decorResearchBlock = webResearchRoute.slice(decorResearchStart, decorResearchEnd);
assert.ok(page.includes('const providers = [decorTextProvider] as const') &&
  !page.includes('if (sources.length) break;') &&
  page.includes('const decorSourceScore = (item: any) =>') &&
  page.includes('.sort((a, b) => decorSourceScore(b) - decorSourceScore(a))'),
  'web décor research must use only the explicitly selected provider and rank its accepted results by direct set-design relevance');
assert.ok(decorResearchBlock.includes("searchDecorResearchSources(db, queries.slice(0, 3), provider)") &&
  decorResearchBlock.includes('Promise.all([selectedProvider].map(async provider =>') &&
  decorResearchBlock.includes("selectedProvider: 'serper' | 'tavily' | 'firecrawl' = 'tavily'") &&
  decorResearchBlock.includes('searchNewscastStudioDecorText(programmeNames)') &&
  !decorResearchBlock.includes("['tavily', 'serper', 'firecrawl']") &&
  !decorResearchBlock.includes("Promise.all(['tavily', 'serper', 'firecrawl']") &&
  !decorResearchBlock.includes('www.bing.com/search') &&
  !decorResearchBlock.includes('news.google.com/rss') &&
  !decorResearchBlock.includes('html.duckduckgo.com/html'),
  'full décor research must call only the explicitly selected keyed provider while keeping the separate no-key NewscastStudio lane isolated; no paid-provider fan-out or free-web fallback is allowed');
assert.ok(decorResearchBlock.includes("matchesTitle(candidate.title + ' ' + candidate.snippet)") &&
  decorResearchBlock.includes('isProgrammeSpecificDecorTextSource') &&
  decorResearchBlock.includes('rssItems.sort') &&
  decorResearchBlock.includes('isLowTrustDecorSourceHost'),
  'full décor candidates must pass exact programme identity, direct set-design evidence, and specialist-publisher ranking');
assert.ok(specialistResearchRoute.includes("{ name: 'NewscastStudio / SetStudio', domain: 'newscaststudio.com'") &&
  specialistResearchRoute.includes("{ name: 'The TV Room · Studio A', domain: 'studioa.thetvroom.com'") &&
  specialistResearchRoute.includes("{ name: 'TV Technology', domain: 'tvtechnology.com'") &&
  specialistResearchRoute.includes('Promise.allSettled(directSources.map') &&
  specialistResearchRoute.includes("Promise.allSettled((['tavily', 'serper', 'firecrawl'] as const)") &&
  specialistResearchRoute.includes('searchDecorResearchSources(db, providerQueries, provider)') &&
  specialistResearchRoute.includes('searchNewscastStudioDecorText(titleVariants)') &&
  !specialistResearchRoute.includes('TAVILY_API_KEY') && !specialistResearchRoute.includes('SERPER_API_KEY') &&
  !specialistResearchRoute.includes('FIRECRAWL_API_KEY'),
  'automatic specialist décor discovery runs the three keyed providers independently alongside the separate direct NewscastStudio lane; credentials remain encapsulated');
assert.ok(route.includes("providerCandidates: diagnosticNumber('providerCandidates')") &&
  route.includes('providerAttempts') &&
  route.includes('سرویس‌های پژوهش متنی Tavily، Serper و Firecrawl'),
  'analysis diagnostics must report the actual keyed research providers and their failures');
assert.ok(route.includes('if (!hasDecorEvidence)'), 'the synthesis model must still be skipped when no documentary or verified visual evidence exists');
console.log('PASS keyed-provider decor analysis guardrails: no gallery dependency, season-aware web research, source citations, one selected provider, and empty-field-only proposals.');
