import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DAILY_APP_BUDGET_NEURONS = 10_000;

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
  const totals = await db.prepare(`SELECT
      COUNT(*) AS inference_count,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(estimated_neurons), 0) AS estimated_neurons,
      COALESCE(SUM(CASE WHEN usage_available = 0 THEN 1 ELSE 0 END), 0) AS unmetered_calls
    FROM ai_usage_events WHERE day_utc = ?`)
    .bind(dayUtc)
    .first<{
      inference_count: number; prompt_tokens: number; completion_tokens: number;
      total_tokens: number; estimated_neurons: number; unmetered_calls: number;
    }>();

  const modelRows = await db.prepare(`SELECT model, COUNT(*) AS inference_count,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(estimated_neurons), 0) AS estimated_neurons,
      COALESCE(SUM(CASE WHEN usage_available = 0 THEN 1 ELSE 0 END), 0) AS unmetered_calls
    FROM ai_usage_events WHERE day_utc = ? GROUP BY model ORDER BY estimated_neurons DESC`)
    .bind(dayUtc)
    .all<{
      model: string; inference_count: number; total_tokens: number;
      estimated_neurons: number; unmetered_calls: number;
    }>();

  const used = Number(totals?.estimated_neurons || 0);
  const unmeteredCalls = Number(totals?.unmetered_calls || 0);
  return NextResponse.json({
    dayUtc,
    resetAt,
    trackingStartedAt: trackingMeta?.tracking_started_at ? new Date(Number(trackingMeta.tracking_started_at) * 1000).toISOString() : null,
    dailyBudgetNeurons: DAILY_APP_BUDGET_NEURONS,
    app: {
      inferenceCount: Number(totals?.inference_count || 0),
      promptTokens: Number(totals?.prompt_tokens || 0),
      completionTokens: Number(totals?.completion_tokens || 0),
      totalTokens: Number(totals?.total_tokens || 0),
      estimatedUsedNeurons: Number(used.toFixed(3)),
      estimatedRemainingNeurons: Number(Math.max(0, DAILY_APP_BUDGET_NEURONS - used).toFixed(3)),
      unmeteredCalls,
      remainingIsUpperBound: true,
      models: (modelRows.results || []).map(row => ({
        model: row.model,
        inferenceCount: Number(row.inference_count || 0),
        totalTokens: Number(row.total_tokens || 0),
        estimatedNeurons: Number(Number(row.estimated_neurons || 0).toFixed(3)),
        unmeteredCalls: Number(row.unmetered_calls || 0),
      })),
    },
    scope: 'bankresaneh-workers-ai-only',
    note: 'این گزارش مصرف موفق Workers AI ثبت‌شده توسط بانک رسانه را نشان می‌دهد. فعالیت سایر Workerها یا برنامه‌های متصل به همین حساب Cloudflare در آن نیست؛ اگر چنین مصرفی وجود داشته باشد، مانده واقعی حساب می‌تواند کمتر باشد. در نبود توکن مصرف مدل نیز آن فراخوانی در شمار درخواست‌ها ثبت می‌شود اما نورون آن قابل محاسبه نیست.',
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}
