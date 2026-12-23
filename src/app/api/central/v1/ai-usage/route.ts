import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { getAiProviderStatus } from '@/lib/ai-provider-secrets';
import { getTavilyUsageSnapshot } from '@/lib/research-provider-orchestrator';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DAILY_APP_BUDGET_NEURONS = 10_000;
const DEFAULT_CLOUDFLARE_ACCOUNT_ID = '128caa74c4d03e4cf84cd0d2b3f07bbf';

function readEnv() {
  let env: Record<string, unknown> = {};
  try { env = getCloudflareContext().env as Record<string, unknown>; } catch { /* local runtime */ }
  return { ...env, ...process.env };
}
function hasKey(env: Record<string, unknown>, ...keys: string[]) {
  return keys.some(key => typeof env[key] === 'string' && String(env[key]).trim().length > 0);
}

async function readFirecrawlAccountUsage() {
  const env = readEnv();
  const apiKey = typeof env.FIRECRAWL_API_KEY === 'string' ? env.FIRECRAWL_API_KEY.trim() : '';
  if (!apiKey) return { configured: false, available: false, error: 'FIRECRAWL_API_KEY_MISSING' };
  const headers = { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' };
  try {
    const [balanceResponse, historyResponse] = await Promise.all([
      fetch('https://api.firecrawl.dev/v2/team/credit-usage', {
        method: 'GET', headers, cache: 'no-store', signal: AbortSignal.timeout(8_000),
      }),
      fetch('https://api.firecrawl.dev/v2/team/credit-usage/historical', {
        method: 'GET', headers, cache: 'no-store', signal: AbortSignal.timeout(8_000),
      }).catch(() => null),
    ]);
    if (!balanceResponse.ok) {
      return { configured: true, available: false, error: balanceResponse.status === 401 || balanceResponse.status === 403 ? 'FIRECRAWL_AUTH_FAILED' : 'FIRECRAWL_USAGE_UNAVAILABLE' };
    }
    const payload = await balanceResponse.json() as any;
    const data = payload?.data || {};
    const remainingCredits = Number(data.remainingCredits);
    const planCredits = Number(data.planCredits);
    if (payload?.success !== true || !Number.isFinite(remainingCredits) || !Number.isFinite(planCredits)) {
      return { configured: true, available: false, error: 'FIRECRAWL_USAGE_INVALID_RESPONSE' };
    }
    let currentPeriodCreditsUsed: number | null = null;
    if (historyResponse?.ok) {
      const history = await historyResponse.json().catch(() => null) as any;
      const periods = Array.isArray(history?.periods) ? history.periods : [];
      const start = typeof data.billingPeriodStart === 'string' ? data.billingPeriodStart : null;
      const matching = periods.find((period: any) => start && period?.startDate === start)
        || periods.find((period: any) => period?.endDate === data.billingPeriodEnd);
      if (matching && Number.isFinite(Number(matching.totalCredits))) currentPeriodCreditsUsed = Number(matching.totalCredits);
    }
    return {
      configured: true, available: true, remainingCredits, planCredits,
      billingPeriodStart: data.billingPeriodStart || null,
      billingPeriodEnd: data.billingPeriodEnd || null,
      currentPeriodCreditsUsed,
      historyAvailable: currentPeriodCreditsUsed !== null,
      checkedAt: new Date().toISOString(),
      source: 'firecrawl-team-credit-usage',
    };
  } catch (error) {
    console.warn('[ai-usage] Firecrawl account usage unavailable', error instanceof Error ? error.message.slice(0, 160) : 'unknown');
    return { configured: true, available: false, error: 'FIRECRAWL_USAGE_UNAVAILABLE' };
  }
}

async function readCloudflareAccountAiUsage(dayUtc: string) {
  const env = readEnv();
  const token = env.CF_ANALYTICS_TOKEN;
  const accountId = env.CF_ACCOUNT_ID || env.CLOUDFLARE_ACCOUNT_ID || DEFAULT_CLOUDFLARE_ACCOUNT_ID;
  if (typeof token !== 'string' || !token.trim()) {
    return { configured: false, available: false, error: 'CF_ANALYTICS_TOKEN_MISSING' };
  }
  const query = `query($account: String!, $day: Date!) {
    viewer {
      accounts(filter: { accountTag: $account }) {
        aiInferenceAdaptiveGroups(limit: 200, filter: { date: $day }) {
          count
          sum { totalNeurons totalInputTokens totalOutputTokens }
          dimensions { modelId }
        }
      }
    }
  }`;
  try {
    const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { account: String(accountId).trim(), day: dayUtc } }),
      cache: 'no-store',
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return { configured: true, available: false, error: response.status === 401 || response.status === 403 ? 'CF_ANALYTICS_AUTH_FAILED' : 'CF_ANALYTICS_UNAVAILABLE' };
    const payload = await response.json() as any;
    if (Array.isArray(payload?.errors) && payload.errors.length) {
      console.error('[ai-usage] Cloudflare Analytics query failed', JSON.stringify(payload.errors).slice(0, 400));
      return { configured: true, available: false, error: 'CF_ANALYTICS_QUERY_FAILED' };
    }
    const groups = payload?.data?.viewer?.accounts?.[0]?.aiInferenceAdaptiveGroups;
    if (!Array.isArray(groups)) return { configured: true, available: false, error: 'CF_ANALYTICS_EMPTY_RESPONSE' };
    const models = groups.map((group: any) => ({
      model: String(group?.dimensions?.modelId || 'unknown'),
      requests: Number(group?.count || 0),
      neurons: Number(group?.sum?.totalNeurons || 0),
      inputTokens: Number(group?.sum?.totalInputTokens || 0),
      outputTokens: Number(group?.sum?.totalOutputTokens || 0),
    }));
    const totalNeurons = models.reduce((sum: number, item: any) => sum + (Number.isFinite(item.neurons) ? item.neurons : 0), 0);
    const totalRequests = models.reduce((sum: number, item: any) => sum + (Number.isFinite(item.requests) ? item.requests : 0), 0);
    return {
      configured: true, available: true, dayUtc,
      totalNeurons: Number(totalNeurons.toFixed(3)), totalRequests,
      freeAllocationNeurons: DAILY_APP_BUDGET_NEURONS,
      remainingFreeNeurons: Number(Math.max(0, DAILY_APP_BUDGET_NEURONS - totalNeurons).toFixed(3)),
      overFreeAllocationNeurons: Number(Math.max(0, totalNeurons - DAILY_APP_BUDGET_NEURONS).toFixed(3)),
      models: models.sort((a: any, b: any) => b.neurons - a.neurons),
      checkedAt: new Date().toISOString(), source: 'cloudflare-account-analytics',
    };
  } catch (error) {
    console.error('[ai-usage] Cloudflare Analytics unavailable', error instanceof Error ? error.message.slice(0, 180) : 'unknown');
    return { configured: true, available: false, error: 'CF_ANALYTICS_UNAVAILABLE' };
  }
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  if (user.role !== 'manager' && user.role !== 'admin') {
    return NextResponse.json({ error: 'نمایش مصرف سرویس‌های هوش مصنوعی فقط برای مدیر و ادمین مجاز است.' }, { status: 403 });
  }

  const now = new Date();
  const dayUtc = now.toISOString().slice(0, 10);
  const resetAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
  const env = readEnv();
  const [trackingMeta, accountAnalytics, totals, attempts, analysisCosts, modelRows, providerRows, providerAttemptRows, tavilyUsage, firecrawlAccountUsage, aiKeys] = await Promise.all([
    db.prepare('SELECT tracking_started_at FROM ai_usage_meta WHERE id = 1').first<{ tracking_started_at: number }>(),
    readCloudflareAccountAiUsage(dayUtc),
    db.prepare(`SELECT COUNT(*) AS inference_count,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_neurons), 0) AS estimated_neurons,
        COALESCE(SUM(CASE WHEN usage_available = 0 THEN 1 ELSE 0 END), 0) AS unmetered_calls
      FROM ai_usage_events WHERE day_utc = ? AND provider = 'cloudflare-workers-ai'`)
      .bind(dayUtc).first<any>(),
    db.prepare(`SELECT COUNT(*) AS total_attempts,
        COUNT(CASE WHEN outcome = 'success' THEN 1 END) AS successful_attempts,
        COUNT(CASE WHEN outcome = 'failed' THEN 1 END) AS failed_attempts
      FROM ai_usage_attempts WHERE day_utc = ?`).bind(dayUtc).first<any>(),
    db.prepare(`SELECT
        COUNT(CASE WHEN operation IN ('decor-report-synthesis', 'decor-report-synthesis-fallback') AND usage_available = 1 THEN 1 END) AS synthesis_samples,
        AVG(CASE WHEN operation IN ('decor-report-synthesis', 'decor-report-synthesis-fallback') AND usage_available = 1 THEN estimated_neurons END) AS avg_synthesis_neurons,
        COUNT(CASE WHEN operation = 'decor-image-review' AND usage_available = 1 THEN 1 END) AS image_review_samples,
        AVG(CASE WHEN operation = 'decor-image-review' AND usage_available = 1 THEN estimated_neurons END) AS avg_image_review_neurons
      FROM ai_usage_events WHERE day_utc = ? AND provider = 'cloudflare-workers-ai'`).bind(dayUtc).first<any>(),
    db.prepare(`SELECT model, COUNT(*) AS inference_count, COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_neurons), 0) AS estimated_neurons,
        COALESCE(SUM(CASE WHEN usage_available = 0 THEN 1 ELSE 0 END), 0) AS unmetered_calls
      FROM ai_usage_events WHERE day_utc = ? AND provider = 'cloudflare-workers-ai'
      GROUP BY model ORDER BY estimated_neurons DESC`).bind(dayUtc).all<any>(),
    db.prepare(`SELECT provider, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens, COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(CASE WHEN usage_available = 0 THEN 1 ELSE 0 END), 0) AS unmetered_calls
      FROM ai_usage_events WHERE day_utc = ? AND provider <> 'cloudflare-workers-ai'
      GROUP BY provider`).bind(dayUtc).all<any>(),
    db.prepare(`SELECT provider, COUNT(*) AS total_attempts,
        COUNT(CASE WHEN outcome = 'success' THEN 1 END) AS successful_attempts,
        COUNT(CASE WHEN outcome = 'failed' THEN 1 END) AS failed_attempts
      FROM ai_usage_attempts WHERE day_utc = ? GROUP BY provider`).bind(dayUtc).all<any>(),
    getTavilyUsageSnapshot(db).catch(error => {
      console.warn('[ai-usage] research usage snapshot unavailable', error instanceof Error ? error.message : 'unknown');
      return null;
    }),
    readFirecrawlAccountUsage(),
    getAiProviderStatus(db).catch(() => ({ gemini: false, openai: false, qwen: false })),
  ]);

  const researchDaily = await db.prepare(`SELECT provider, COALESCE(SUM(request_count), 0) AS requests
    FROM research_provider_usage WHERE usage_day = ?
      AND provider IN ('firecrawl_decor', 'firecrawl_decor_images')
    GROUP BY provider`).bind(dayUtc).all<any>().catch(() => ({ results: [] as any[] }));
  const researchLifetime = await db.prepare(`SELECT provider, COALESCE(SUM(request_count), 0) AS requests
    FROM research_provider_usage WHERE provider IN ('firecrawl_decor', 'firecrawl_decor_images')
    GROUP BY provider`).all<any>().catch(() => ({ results: [] as any[] }));

  const dailyFirecrawlText = Number((researchDaily.results || []).find((r: any) => r.provider === 'firecrawl_decor')?.requests || 0);
  const dailyFirecrawlImages = Number((researchDaily.results || []).find((r: any) => r.provider === 'firecrawl_decor_images')?.requests || 0);
  const lifetimeFirecrawlText = Number((researchLifetime.results || []).find((r: any) => r.provider === 'firecrawl_decor')?.requests || 0);
  const lifetimeFirecrawlImages = Number((researchLifetime.results || []).find((r: any) => r.provider === 'firecrawl_decor_images')?.requests || 0);

  const avgSynthesis = analysisCosts?.avg_synthesis_neurons == null ? null : Number(analysisCosts.avg_synthesis_neurons);
  const avgImageReview = analysisCosts?.avg_image_review_neurons == null ? null : Number(analysisCosts.avg_image_review_neurons);
  const synthesisSamples = Number(analysisCosts?.synthesis_samples || 0);
  const imageReviewSamples = Number(analysisCosts?.image_review_samples || 0);
  const estimatedNeuronsPerFullAnalysis = synthesisSamples || imageReviewSamples
    ? Number(((avgSynthesis ?? 0) + (avgImageReview ?? 0) * 3).toFixed(3)) : null;
  const analysisAssumption = synthesisSamples > 0 && imageReviewSamples > 0
    ? 'three image reviews plus one Workers AI text synthesis'
    : imageReviewSamples > 0 ? 'three image reviews; text synthesis is not metered by Workers AI'
      : 'one Workers AI text synthesis; no image review sample';

  const used = Number(totals?.estimated_neurons || 0);
  const unmeteredCalls = Number(totals?.unmetered_calls || 0);
  const externalUsage = (providerRows.results || []).map((row: any) => ({
    provider: String(row.provider), requests: Number(row.requests || 0),
    promptTokens: Number(row.prompt_tokens || 0), completionTokens: Number(row.completion_tokens || 0),
    totalTokens: Number(row.total_tokens || 0), unmeteredCalls: Number(row.unmetered_calls || 0),
    attempts: (providerAttemptRows.results || []).find((item: any) => item.provider === row.provider) || null,
  }));
  const deepSeekUsage = externalUsage.find((item: any) => item.provider === 'deepseek') || null;
  const geminiUsage = externalUsage.find((item: any) => item.provider === 'gemini') || null;
  const openaiUsage = externalUsage.find((item: any) => item.provider === 'openai') || null;
  const qwenUsage = externalUsage.find((item: any) => item.provider === 'qwen') || null;
  const cfAttemptRows = (providerAttemptRows.results || []).filter((item: any) => item.provider === 'cloudflare-workers-ai');
  const cfAttempts = cfAttemptRows.reduce((acc: any, item: any) => ({
    total: acc.total + Number(item.total_attempts || 0),
    successful: acc.successful + Number(item.successful_attempts || 0),
    failed: acc.failed + Number(item.failed_attempts || 0),
  }), { total: 0, successful: 0, failed: 0 });
  const research = tavilyUsage as any;
  const services = [
    {
      id: 'cloudflare-workers-ai', name: 'Cloudflare Workers AI', configured: !!env.AI && typeof (env.AI as any).run === 'function',
      todayRequests: Number(totals?.inference_count || 0), todayTokens: Number(totals?.total_tokens || 0),
      failedAttempts: cfAttempts.failed, accountAnalytics,
      quotaSource: accountAnalytics.available ? 'Cloudflare Account Analytics' : 'گزارش حساب نیازمند CF_ANALYTICS_TOKEN است',
      quotaKnown: !!accountAnalytics.available,
    },
    { id: 'deepseek', name: 'DeepSeek', configured: hasKey(env, 'DEEPSEEK_TEXT_API_KEY', 'DEEPSEEK_API_KEY', 'DEEPSEEK_KEY'),
      todayRequests: deepSeekUsage?.requests ?? 0, todayTokens: deepSeekUsage?.totalTokens ?? 0, failedAttempts: Number(deepSeekUsage?.attempts?.failed_attempts || 0),
      quotaSource: 'موجودی حساب در تب تنظیم مدل‌ها؛ سقف توکن روزانه از API در دسترس نیست', quotaKnown: false },
    { id: 'gemini', name: 'Gemini', configured: !!aiKeys.gemini,
      todayRequests: geminiUsage?.requests ?? 0, todayTokens: geminiUsage?.totalTokens ?? 0, failedAttempts: Number(geminiUsage?.attempts?.failed_attempts || 0),
      quotaSource: 'سهمیهٔ حساب از این API Key قابل خواندن نیست؛ فقط مصرف ثبت‌شدهٔ بانک‌رسانه', quotaKnown: false },
    { id: 'openai', name: 'OpenAI', configured: !!aiKeys.openai,
      todayRequests: openaiUsage?.requests ?? 0, todayTokens: openaiUsage?.totalTokens ?? 0, failedAttempts: Number(openaiUsage?.attempts?.failed_attempts || 0),
      quotaSource: 'سهمیه/بودجهٔ حساب از این API Key قابل خواندن نیست؛ فقط مصرف ثبت‌شدهٔ بانک‌رسانه', quotaKnown: false },
    { id: 'qwen', name: 'Qwen خارجی', configured: !!aiKeys.qwen,
      todayRequests: qwenUsage?.requests ?? 0, todayTokens: qwenUsage?.totalTokens ?? 0, failedAttempts: Number(qwenUsage?.attempts?.failed_attempts || 0),
      quotaSource: 'سهمیهٔ حساب از این API Key قابل خواندن نیست؛ فقط مصرف ثبت‌شدهٔ بانک‌رسانه', quotaKnown: false },
    { id: 'tavily', name: 'Tavily', configured: !!(research?.general?.configured || research?.decor?.configured || research?.decorImages?.configured),
      todayRequests: Number(research?.localDaily?.general?.used || 0) + Number(research?.localDaily?.decor?.used || 0) + Number(research?.localDaily?.decorImages?.used || 0),
      accountUsage: { general: research?.general, decor: research?.decor, decorImages: research?.decorImages }, keySources: research?.keySources || null,
      quotaSource: 'مصرف و ماندهٔ چرخهٔ حساب از API رسمی Tavily؛ شمار درخواست‌های روزانهٔ برنامه جداگانه', quotaKnown: !!(research?.general?.ok || research?.decor?.ok || research?.decorImages?.ok) },
    { id: 'serper', name: 'Serper', configured: !!research?.serper?.configured,
      todayRequests: Number(research?.serper?.today?.total || 0), lifetimeRequests: Number(research?.serper?.lifetime?.total || 0),
      quotaSource: 'Serper موجودی/سقف حساب را از API کلید گزارش نمی‌کند؛ فقط شمار درخواست‌های ثبت‌شدهٔ بانک‌رسانه', quotaKnown: false },
    { id: 'firecrawl', name: 'Firecrawl', configured: hasKey(env, 'FIRECRAWL_API_KEY'),
      todayRequests: dailyFirecrawlText + dailyFirecrawlImages, lifetimeRequests: lifetimeFirecrawlText + lifetimeFirecrawlImages,
      accountUsage: firecrawlAccountUsage,
      quotaSource: firecrawlAccountUsage.available ? 'اعتبار باقیمانده و دورهٔ صورتحساب از API رسمی Firecrawl؛ مصرف روزانهٔ برنامه جداگانه' : 'گزارش حساب Firecrawl در دسترس نیست؛ شمار درخواست‌های داخلی برنامه همچنان ثبت می‌شود',
      quotaKnown: !!firecrawlAccountUsage.available },
  ];

  return NextResponse.json({
    dayUtc, resetAt,
    trackingStartedAt: trackingMeta?.tracking_started_at ? new Date(Number(trackingMeta.tracking_started_at) * 1000).toISOString() : null,
    dailyBudgetNeurons: DAILY_APP_BUDGET_NEURONS,
    accountAnalytics,
    app: {
      inferenceCount: Number(totals?.inference_count || 0),
      attemptCount: Number(attempts?.total_attempts || 0),
      successfulAttempts: Number(attempts?.successful_attempts || 0),
      failedAttempts: Number(attempts?.failed_attempts || 0),
      promptTokens: Number(totals?.prompt_tokens || 0),
      completionTokens: Number(totals?.completion_tokens || 0),
      totalTokens: Number(totals?.total_tokens || 0),
      estimatedUsedNeurons: Number(used.toFixed(3)),
      estimatedRemainingNeurons: Number(Math.max(0, DAILY_APP_BUDGET_NEURONS - used).toFixed(3)),
      unmeteredCalls, remainingIsUpperBound: true,
      analysisEstimate: {
        assumption: analysisAssumption, synthesisSamples, imageReviewSamples, estimatedNeuronsPerFullAnalysis,
        estimatedRemainingFullAnalyses: unmeteredCalls === 0 && estimatedNeuronsPerFullAnalysis && estimatedNeuronsPerFullAnalysis > 0
          ? Math.floor(Math.max(0, DAILY_APP_BUDGET_NEURONS - used) / estimatedNeuronsPerFullAnalysis) : null,
      },
      models: (modelRows.results || []).map((row: any) => ({
        model: row.model, inferenceCount: Number(row.inference_count || 0), totalTokens: Number(row.total_tokens || 0),
        estimatedNeurons: Number(Number(row.estimated_neurons || 0).toFixed(3)), unmeteredCalls: Number(row.unmetered_calls || 0),
      })),
    },
    externalUsage,
    researchUsage: tavilyUsage,
    services,
    scope: 'bankresaneh-provider-usage-only',
    note: accountAnalytics.available
      ? 'گزارش Cloudflare Account Analytics مصرف همه Workerهای حساب را نشان می‌دهد؛ مصرف ثبت‌شدهٔ بانک‌رسانه جداست. برای Gemini/OpenAI/Qwen فقط مصرف ثبت‌شده در بانک‌رسانه نمایش داده می‌شود و سهمیهٔ حساب از این کلیدها قابل استعلام نیست. Tavily از API رسمی خودش گزارش چرخهٔ حساب می‌دهد؛ Serper و Firecrawl فقط شمار درخواست‌های برنامه را ارائه می‌کنند.'
      : 'مصرف نورونی داخلی بانک‌رسانه فقط درخواست‌های همین برنامه است، نه کل حساب Cloudflare. برای عدد واقعی کل حساب، CF_ANALYTICS_TOKEN با مجوز Account Analytics Read لازم است. Gemini/OpenAI/Qwen سهمیهٔ حساب را از این کلیدها قابل استعلام نمی‌کنند؛ Tavily API usage و شمار درخواست‌های Serper/Firecrawl جداگانه نمایش داده می‌شود.',
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}
