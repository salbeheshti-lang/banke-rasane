import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { getCloudflareContext } from '@opennextjs/cloudflare';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DAILY_APP_BUDGET_NEURONS = 10_000;
const DEFAULT_CLOUDFLARE_ACCOUNT_ID = '128caa74c4d03e4cf84cd0d2b3f07bbf';

async function readCloudflareAccountAiUsage(dayUtc: string) {
  let env: Record<string, unknown> = {};
  try { env = getCloudflareContext().env as Record<string, unknown>; } catch { /* local runtime */ }
  const token = [env.CF_ANALYTICS_TOKEN, process.env.CF_ANALYTICS_TOKEN]
    .find((value) => typeof value === 'string' && value.trim());
  const accountId = [env.CF_ACCOUNT_ID, env.CLOUDFLARE_ACCOUNT_ID, process.env.CF_ACCOUNT_ID, process.env.CLOUDFLARE_ACCOUNT_ID]
    .find((value) => typeof value === 'string' && value.trim()) || DEFAULT_CLOUDFLARE_ACCOUNT_ID;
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
      console.error('[ai-usage] Cloudflare Analytics GraphQL rejected the query', JSON.stringify(payload.errors).slice(0, 400));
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
      configured: true, available: true, dayUtc, totalNeurons: Number(totalNeurons.toFixed(3)),
      totalRequests, freeAllocationNeurons: DAILY_APP_BUDGET_NEURONS,
      remainingFreeNeurons: Number(Math.max(0, DAILY_APP_BUDGET_NEURONS - totalNeurons).toFixed(3)),
      overFreeAllocationNeurons: Number(Math.max(0, totalNeurons - DAILY_APP_BUDGET_NEURONS).toFixed(3)),
      models: models.sort((a: any, b: any) => b.neurons - a.neurons),
      checkedAt: new Date().toISOString(),
      source: 'cloudflare-account-analytics',
    };
  } catch (error) {
    console.error('[ai-usage] Cloudflare account Analytics request failed', error instanceof Error ? error.message.slice(0, 180) : 'unknown');
    return { configured: true, available: false, error: 'CF_ANALYTICS_UNAVAILABLE' };
  }
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  if (user.role !== 'manager' && user.role !== 'admin') {
    return NextResponse.json({ error: 'نمایش سهمیه هوش مصنوعی فقط برای مدیر و ادمین مجاز است.' }, { status: 403 });
  }

  const now = new Date();
  const dayUtc = now.toISOString().slice(0, 10);
  const resetAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
  const trackingMeta = await db.prepare('SELECT tracking_started_at FROM ai_usage_meta WHERE id = 1').first<{ tracking_started_at: number }>();
  const accountAnalytics = await readCloudflareAccountAiUsage(dayUtc);
  const totals = await db.prepare(`SELECT
      COUNT(*) AS inference_count,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(estimated_neurons), 0) AS estimated_neurons,
      COALESCE(SUM(CASE WHEN usage_available = 0 THEN 1 ELSE 0 END), 0) AS unmetered_calls
    FROM ai_usage_events WHERE day_utc = ? AND provider = 'cloudflare-workers-ai'`)
    .bind(dayUtc)
    .first<{
      inference_count: number; prompt_tokens: number; completion_tokens: number;
      total_tokens: number; estimated_neurons: number; unmetered_calls: number;
    }>();

  const attemptTotals = await db.prepare(`SELECT
      COUNT(*) AS total_attempts,
      COUNT(CASE WHEN outcome = 'success' THEN 1 END) AS successful_attempts,
      COUNT(CASE WHEN outcome = 'failed' THEN 1 END) AS failed_attempts
    FROM ai_usage_attempts WHERE day_utc = ?`)
    .bind(dayUtc)
    .first<{ total_attempts: number; successful_attempts: number; failed_attempts: number }>();

  const analysisCosts = await db.prepare(`SELECT
      COUNT(CASE WHEN operation IN ('decor-report-synthesis', 'decor-report-synthesis-fallback') AND usage_available = 1 THEN 1 END) AS synthesis_samples,
      AVG(CASE WHEN operation IN ('decor-report-synthesis', 'decor-report-synthesis-fallback') AND usage_available = 1 THEN estimated_neurons END) AS avg_synthesis_neurons,
      COUNT(CASE WHEN operation = 'decor-image-review' AND usage_available = 1 THEN 1 END) AS image_review_samples,
      AVG(CASE WHEN operation = 'decor-image-review' AND usage_available = 1 THEN estimated_neurons END) AS avg_image_review_neurons
    FROM ai_usage_events WHERE day_utc = ? AND provider = 'cloudflare-workers-ai'`)
    .bind(dayUtc)
    .first<{
      synthesis_samples: number; avg_synthesis_neurons: number | null;
      image_review_samples: number; avg_image_review_neurons: number | null;
    }>();

  const avgSynthesis = analysisCosts?.avg_synthesis_neurons == null ? null : Number(analysisCosts.avg_synthesis_neurons);
  const avgImageReview = analysisCosts?.avg_image_review_neurons == null ? null : Number(analysisCosts.avg_image_review_neurons);
  const synthesisSamples = Number(analysisCosts?.synthesis_samples || 0);
  const imageReviewSamples = Number(analysisCosts?.image_review_samples || 0);
  const hasAnalysisCostSamples = synthesisSamples > 0 || imageReviewSamples > 0;
  const estimatedNeuronsPerFullAnalysis = hasAnalysisCostSamples
    ? Number(((avgSynthesis ?? 0) + (avgImageReview ?? 0) * 3).toFixed(3))
    : null;
  const analysisAssumption = synthesisSamples > 0 && imageReviewSamples > 0
    ? 'three image reviews plus one Workers AI text synthesis'
    : imageReviewSamples > 0
      ? 'three image reviews; text synthesis is not metered by Workers AI'
      : 'one Workers AI text synthesis; no image review sample';

  const modelRows = await db.prepare(`SELECT model, COUNT(*) AS inference_count,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(estimated_neurons), 0) AS estimated_neurons,
      COALESCE(SUM(CASE WHEN usage_available = 0 THEN 1 ELSE 0 END), 0) AS unmetered_calls
    FROM ai_usage_events WHERE day_utc = ? AND provider = 'cloudflare-workers-ai' GROUP BY model ORDER BY estimated_neurons DESC`)
    .bind(dayUtc)
    .all<{
      model: string; inference_count: number; total_tokens: number;
      estimated_neurons: number; unmetered_calls: number;
    }>();

  const deepSeekTotals = await db.prepare(`SELECT
      COUNT(*) AS inference_count,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(CASE WHEN usage_available = 0 THEN 1 ELSE 0 END), 0) AS unmetered_calls
    FROM ai_usage_events WHERE day_utc = ? AND provider = 'deepseek'`)
    .bind(dayUtc)
    .first<{ inference_count: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; unmetered_calls: number }>();

  const deepSeekModelRows = await db.prepare(`SELECT model, COUNT(*) AS inference_count,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(CASE WHEN usage_available = 0 THEN 1 ELSE 0 END), 0) AS unmetered_calls
    FROM ai_usage_events WHERE day_utc = ? AND provider = 'deepseek'
    GROUP BY model ORDER BY total_tokens DESC`)
    .bind(dayUtc)
    .all<{ model: string; inference_count: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; unmetered_calls: number }>();

  const used = Number(totals?.estimated_neurons || 0);
  const unmeteredCalls = Number(totals?.unmetered_calls || 0);
  return NextResponse.json({
    dayUtc,
    resetAt,
    trackingStartedAt: trackingMeta?.tracking_started_at ? new Date(Number(trackingMeta.tracking_started_at) * 1000).toISOString() : null,
    dailyBudgetNeurons: DAILY_APP_BUDGET_NEURONS,
    accountAnalytics,
    deepSeek: {
      inferenceCount: Number(deepSeekTotals?.inference_count || 0),
      promptTokens: Number(deepSeekTotals?.prompt_tokens || 0),
      completionTokens: Number(deepSeekTotals?.completion_tokens || 0),
      totalTokens: Number(deepSeekTotals?.total_tokens || 0),
      unmeteredCalls: Number(deepSeekTotals?.unmetered_calls || 0),
      models: (deepSeekModelRows.results || []).map(row => ({
        model: row.model,
        inferenceCount: Number(row.inference_count || 0),
        promptTokens: Number(row.prompt_tokens || 0),
        completionTokens: Number(row.completion_tokens || 0),
        totalTokens: Number(row.total_tokens || 0),
        unmeteredCalls: Number(row.unmetered_calls || 0),
      })),
    },
    app: {
      inferenceCount: Number(totals?.inference_count || 0),
      attemptCount: Number(attemptTotals?.total_attempts || 0),
      successfulAttempts: Number(attemptTotals?.successful_attempts || 0),
      failedAttempts: Number(attemptTotals?.failed_attempts || 0),
      promptTokens: Number(totals?.prompt_tokens || 0),
      completionTokens: Number(totals?.completion_tokens || 0),
      totalTokens: Number(totals?.total_tokens || 0),
      estimatedUsedNeurons: Number(used.toFixed(3)),
      estimatedRemainingNeurons: Number(Math.max(0, DAILY_APP_BUDGET_NEURONS - used).toFixed(3)),
      unmeteredCalls,
      remainingIsUpperBound: true,
      analysisEstimate: {
        assumption: analysisAssumption,
        synthesisSamples,
        imageReviewSamples,
        estimatedNeuronsPerFullAnalysis,
        estimatedRemainingFullAnalyses: unmeteredCalls === 0 && estimatedNeuronsPerFullAnalysis && estimatedNeuronsPerFullAnalysis > 0
          ? Math.floor(Math.max(0, DAILY_APP_BUDGET_NEURONS - used) / estimatedNeuronsPerFullAnalysis)
          : null,
      },
      models: (modelRows.results || []).map(row => ({
        model: row.model,
        inferenceCount: Number(row.inference_count || 0),
        totalTokens: Number(row.total_tokens || 0),
        estimatedNeurons: Number(Number(row.estimated_neurons || 0).toFixed(3)),
        unmeteredCalls: Number(row.unmetered_calls || 0),
      })),
    },
    scope: 'bankresaneh-provider-usage-only',
    note: accountAnalytics.available
      ? 'accountAnalytics گزارش واقعی و حساب‌محور Cloudflare است و مصرف همه Workerهای حساب را شامل می‌شود؛ app فقط زیرمجموعه بانک رسانه است. خواندن این گزارش از سهمیه Workers AI نورون مصرف نمی‌کند.'
      : 'app فقط مصرف ثبت‌شده بانک رسانه است و مصرف سایر Workerهای حساب را شامل نمی‌شود. برای مانده واقعی حساب، Secret با نام CF_ANALYTICS_TOKEN و مجوز Account Analytics Read لازم است. خواندن Analytics از سهمیه Workers AI نورون مصرف نمی‌کند. مصرف DeepSeek جداگانه بر اساس توکن‌های برگشتی API ثبت می‌شود.',
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}
